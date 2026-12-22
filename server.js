import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';

const { PORT = 3000, JWT_SECRET = crypto.randomBytes(32).toString('hex'), GROQ_API_KEY, ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
const MODEL = process.env.GROQ_MODEL || 'llama-3.1-8b-instant';
const OVERS = 5, TICK = 2500;
const db = new DatabaseSync(process.env.DB_PATH || 'krikbuzz.db');
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,email TEXT UNIQUE,name TEXT,hash TEXT,role TEXT DEFAULT 'fan');
CREATE TABLE IF NOT EXISTS balls(seq INTEGER PRIMARY KEY,game INT,innings INT,over INT,batter TEXT,bowler TEXT,runs INT,extra TEXT,wicket INT,commentary TEXT);
CREATE TABLE IF NOT EXISTS predictions(user INT,game INT,innings INT,over INT,bucket TEXT,points INT,UNIQUE(user,game,innings,over));
CREATE TABLE IF NOT EXISTS chat(id INTEGER PRIMARY KEY,user INT,name TEXT,text TEXT,at INT);`);
const all = (q, ...a) => db.prepare(q).all(...a);
const get = (q, ...a) => db.prepare(q).get(...a);
const run = (q, ...a) => db.prepare(q).run(...a);

// ---------- auth ----------
const scrypt = (p, salt = crypto.randomBytes(16).toString('hex')) => salt + ':' + crypto.scryptSync(p, salt, 32).toString('hex');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const sign = d => crypto.createHmac('sha256', JWT_SECRET).update(d).digest('base64url');
const session = u => {
  const d = Buffer.from(JSON.stringify({ id: u.id, exp: Date.now() + 864e5 })).toString('base64url');
  return { token: d + '.' + sign(d), user: { id: u.id, email: u.email, name: u.name, role: u.role } };
};
function auth(req) {
  const [d, s] = (req.headers.authorization || '').replace('Bearer ', '').split('.');
  if (!s || !same(s, sign(d))) fail(401, 'Log in first');
  const t = JSON.parse(Buffer.from(d, 'base64url'));
  if (t.exp < Date.now()) fail(401, 'Session expired');
  return get('SELECT * FROM users WHERE id=?', t.id) || fail(401, 'Unknown user');
}
function fail(status, message) { throw Object.assign(new Error(message), { status }); }
if (ADMIN_EMAIL && ADMIN_PASSWORD)
  run(`INSERT INTO users(email,name,hash,role) VALUES(?,?,?,'admin') ON CONFLICT(email) DO UPDATE SET role='admin',hash=excluded.hash`,
    ADMIN_EMAIL.toLowerCase(), 'Admin', scrypt(ADMIN_PASSWORD));

// ---------- match state ----------
const TEAMS = [
  { name: 'Godavari Kings', p: 'Arjun Kiran Sameer Naveen Rohit Teja Vivek Manoj Harsha Imran Suresh'.split(' ') },
  { name: 'Deccan Chargers XI', p: 'Ravi Ajay Farhan Deepak Nikhil Pranav Sandeep Vamsi Joseph Karthik Anil'.split(' ') }];
const legal = b => b.extra !== 'wide' && b.extra !== 'noball';
const total = b => b.runs + (b.extra ? 1 : 0);
function score(list) {
  const runs = list.reduce((s, b) => s + total(b), 0), wickets = list.filter(b => b.wicket).length, n = list.filter(legal).length;
  return { runs, wickets, legalBalls: n, overs: `${Math.floor(n / 6)}.${n % 6}`, runRate: n ? +(runs * 6 / n).toFixed(2) : 0 };
}
const gameNow = () => get('SELECT MAX(game) g FROM balls').g || 1;
const inn = (g, i) => all('SELECT * FROM balls WHERE game=? AND innings=? ORDER BY seq', g, i);
const done = l => l.filter(legal).length >= OVERS * 6 || l.filter(b => b.wicket).length >= 10;
function position() { // where the next delivery goes
  let game = gameNow(), innings = get('SELECT MAX(innings) i FROM balls WHERE game=?', game).i || 1, list = inn(game, innings);
  if (done(list)) { if (innings === 1) innings = 2; else { game++; innings = 1; } list = inn(game, innings); }
  return { game, innings, list };
}
function openOver() { // the only over fans may predict: the next one not yet started
  const p = position(), started = p.list.at(-1)?.over || 0;
  if (started < OVERS) return { game: p.game, innings: p.innings, over: started + 1 };
  return p.innings === 1 ? { game: p.game, innings: 2, over: 1 } : { game: p.game + 1, innings: 1, over: 1 };
}
function match() {
  const p = position(), g = gameNow();
  return { id: 'demo', title: `${TEAMS[0].name} v ${TEAMS[1].name}`, status: 'live',
    innings: [1, 2].map(i => ({ innings: i, team: TEAMS[i - 1].name, ...score(inn(g, i)) })),
    current: p.innings, openOver: openOver() };
}

// ---------- LLM (optional; every use has a fallback) ----------
async function llm(system, user) {
  if (!GROQ_API_KEY) return null;
  try {
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST', signal: AbortSignal.timeout(4000),
      headers: { authorization: 'Bearer ' + GROQ_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, temperature: 0.4, max_tokens: 60, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }) });
    return (await r.json()).choices?.[0]?.message?.content?.trim() || null;
  } catch { return null; }
}
const template = b => `${b.bowler} to ${b.batter}: ` + (b.wicket ? 'OUT!' : b.extra ? `${b.extra}, ${total(b)} to the total.` :
  b.runs === 6 ? 'SIX!' : b.runs === 4 ? 'FOUR!' : b.runs ? `${b.runs} run(s).` : 'no run.');
async function commentate(b) {
  const t = await llm('Write one short cricket commentary line using ONLY the given facts. No numbers or names that are not given.', template(b));
  const nums = template(b).match(/\d+/g) || [];
  if (!t || (t.match(/\d+/g) || []).some(n => !nums.includes(n))) return;
  run('UPDATE balls SET commentary=? WHERE seq=?', t, b.seq);
  broadcast({ type: 'commentary', seq: b.seq, commentary: t });
}

// ---------- simulator ----------
const clients = new Set();
function broadcast(m) { const s = JSON.stringify(m); for (const c of clients) if (c.readyState === 1) c.send(s); }
function bowl() {
  const { game, innings, list } = position();
  const n = list.filter(legal).length, wk = list.filter(b => b.wicket).length, over = Math.floor(n / 6) + 1;
  const bat = TEAMS[innings - 1].p, field = TEAMS[2 - innings].p, r = Math.random();
  const b = { game, innings, over, batter: bat[Math.min(wk, 10)], bowler: field[10 - ((over - 1) % 5)],
    runs: 0, extra: r < 0.04 ? 'wide' : r < 0.06 ? 'noball' : null, wicket: r > 0.93 ? 1 : 0 };
  if (!b.wicket && b.extra !== 'wide') b.runs = [0, 0, 0, 1, 1, 1, 2, 3, 4, 6][Math.floor(Math.random() * 10)];
  b.commentary = template(b);
  b.seq = Number(run('INSERT INTO balls(game,innings,over,batter,bowler,runs,extra,wicket,commentary) VALUES(?,?,?,?,?,?,?,?,?)',
    game, innings, over, b.batter, b.bowler, b.runs, b.extra, b.wicket, b.commentary).lastInsertRowid);
  const now = inn(game, innings);
  if ((legal(b) && (n + 1) % 6 === 0) || done(now)) settle(game, innings, over, now);
  broadcast({ type: 'ball', ...b, score: score(now), openOver: openOver() });
  commentate(b); // deliberately not awaited
  return b;
}
const BUCKETS = ['0-5', '6-10', '11+'];
function settle(game, innings, over, list) {
  const runs = list.filter(b => b.over === over).reduce((s, b) => s + total(b), 0);
  const hit = runs <= 5 ? 0 : runs <= 10 ? 1 : 2;
  for (const p of all('SELECT rowid,bucket FROM predictions WHERE game=? AND innings=? AND over=?', game, innings, over)) {
    const d = Math.abs(BUCKETS.indexOf(p.bucket) - hit);
    run('UPDATE predictions SET points=? WHERE rowid=?', d === 0 ? 10 : d === 1 ? 3 : 0, p.rowid);
  }
}

// ---------- Ask the match: the LLM only picks an intent; code produces every number ----------
const INTENTS = ['score', 'top_scorer', 'top_wicket_taker', 'sixes', 'fours', 'run_rate', 'player_runs', 'unsupported'];
function guess(q) {
  if (/last (match|game|season)|career|yesterday|history|20\d\d|will |predict|who.*win/.test(q)) return 'unsupported';
  return [['top_scorer', /top scor|most runs/], ['top_wicket_taker', /most wickets|top (bowler|wicket)/], ['sixes', /six/],
    ['fours', /four|boundar/], ['run_rate', /run ?rate/], ['player_runs', /(how many|runs).*/], ['score', /score/]]
    .find(([, re]) => re.test(q))?.[0] || 'unsupported';
}
async function ask(question) {
  const q = question.toLowerCase(), g = gameNow(), balls = all('SELECT * FROM balls WHERE game=?', g);
  const picked = await llm(`Classify a question about the CURRENT match only. Reply with one of: ${INTENTS.join(', ')}. Anything else is unsupported.`, question);
  let intent = INTENTS.includes(picked) ? picked : guess(q);
  const sum = (key, val) => Object.entries(balls.reduce((m, b) => (m[b[key]] = (m[b[key]] || 0) + val(b), m), {})).sort((a, b) => b[1] - a[1]);
  const bat = b => b.extra === 'wide' ? 0 : b.runs, player = TEAMS.flatMap(t => t.p).find(p => new RegExp(`\\b${p}\\b`, 'i').test(q));
  if (player && /run|score/.test(q) && intent !== 'unsupported') intent = 'player_runs';
  const no = "I can't answer that from this match's data.";
  if (!balls.length) return 'No balls have been bowled yet.';
  const leaders = (rows, unit) => rows[0]?.[1] ? `${rows.filter(r => r[1] === rows[0][1]).map(r => r[0]).join(', ')}: ${rows[0][1]} ${unit}.` : `No ${unit} yet.`;
  if (intent === 'top_scorer') return leaders(sum('batter', bat), 'runs');
  if (intent === 'top_wicket_taker') return leaders(sum('bowler', b => b.wicket), 'wickets');
  if (intent === 'sixes' || intent === 'fours') {
    if (player) return no;
    return `${balls.filter(b => bat(b) === (intent === 'sixes' ? 6 : 4)).length} ${intent} in this match so far.`;
  }
  if (intent === 'player_runs') return player ? `${player} has ${Object.fromEntries(sum('batter', bat))[player] || 0} runs in this match.` : no;
  if (intent === 'score' || intent === 'run_rate')
    return match().innings.filter(i => i.legalBalls).map(i => `${i.team}: ${i.runs}/${i.wickets} in ${i.overs} overs, run rate ${i.runRate}`).join('. ') + '.';
  return no;
}

// ---------- moderation and rate limit ----------
const BAD = /\b(idiot|stupid|moron|bastard|fuck\w*|shit\w*|bitch\w*|asshole)\b/i;
async function abusive(text) {
  return BAD.test(text) || /^yes/i.test(await llm('Is this cricket fan chat message abusive or hateful, in any language? Reply only yes or no.', text) || '');
}
const hits = new Map();
function limit(key, max = 5, ms = 10000) {
  const now = Date.now(), l = (hits.get(key) || []).filter(t => now - t < ms);
  if (l.length >= max) fail(429, 'Slow down and try again in a few seconds');
  hits.set(key, [...l, now]);
}

// ---------- HTTP ----------
async function body(req) {
  let s = '';
  for await (const c of req) if ((s += c).length > 10000) fail(413, 'Too large');
  try { return JSON.parse(s || '{}') || {}; } catch { fail(400, 'Invalid JSON'); }
}
async function route(req, url) {
  const p = url.pathname, m = req.method;
  if (p === '/api/health') return { status: 'ok' };
  if (m === 'POST' && (p === '/api/auth/signup' || p === '/api/auth/login')) {
    limit('auth:' + req.socket.remoteAddress, 30, 60000);
    const { email, password, name } = await body(req), e = String(email || '').toLowerCase();
    if (p.endsWith('login')) {
      const u = get('SELECT * FROM users WHERE email=?', e);
      if (!u || !same(scrypt(String(password), u.hash.split(':')[0]), u.hash)) fail(401, 'Wrong email or password');
      return session(u);
    }
    if (!/^\S+@\S+\.\S+$/.test(e) || String(password || '').length < 6 || !String(name || '').trim()) fail(400, 'Need a name, a valid email and a 6+ character password');
    if (get('SELECT 1 x FROM users WHERE email=?', e)) fail(409, 'Email already registered');
    run('INSERT INTO users(email,name,hash) VALUES(?,?,?)', e, String(name).slice(0, 40), scrypt(String(password)));
    return session(get('SELECT * FROM users WHERE email=?', e));
  }
  if (p === '/api/matches') return { matches: [match()] };
  const [, id, action] = p.match(/^\/api\/matches\/([^/]+)(?:\/(\w+))?$/) || [];
  if (id !== 'demo') fail(404, 'Not found');
  if (m === 'GET') {
    if (!action) return match();
    if (action === 'balls') return { balls: all('SELECT * FROM balls WHERE seq>? ORDER BY seq', Number(url.searchParams.get('since')) || 0) };
    if (action === 'leaderboard') return { leaderboard: all('SELECT u.name,SUM(p.points) points FROM predictions p JOIN users u ON u.id=p.user WHERE points IS NOT NULL GROUP BY u.id ORDER BY points DESC LIMIT 20') };
    if (action === 'chat') return { messages: all('SELECT name,text,at FROM chat ORDER BY id DESC LIMIT 50').reverse() };
  }
  if (m !== 'POST') fail(404, 'Not found');
  const u = auth(req);
  if (action === 'simulate') { if (u.role !== 'admin') fail(403, 'Admin only'); return { ball: bowl() }; }
  const b = await body(req);
  if (action === 'predictions') {
    const o = openOver();
    if (!BUCKETS.includes(b.bucket)) fail(400, 'Bucket must be 0-5, 6-10 or 11+');
    if (b.innings !== o.innings || b.over !== o.over) fail(409, `Locked. Open now: innings ${o.innings}, over ${o.over}`);
    try { run('INSERT INTO predictions(user,game,innings,over,bucket) VALUES(?,?,?,?,?)', u.id, o.game, o.innings, o.over, b.bucket); }
    catch { fail(409, 'You already predicted this over'); }
    return { ok: true };
  }
  const text = String((action === 'ask' ? b.question : b.text) || '').trim().slice(0, 300);
  if (!text) fail(400, 'Type something first');
  if (action === 'ask') { limit('ask:' + u.id); return { answer: await ask(text) }; }
  if (action === 'chat') {
    limit('chat:' + u.id);
    if (await abusive(text)) fail(422, 'Message blocked by moderation');
    const msg = { name: u.name, text, at: Date.now() };
    run('INSERT INTO chat(user,name,text,at) VALUES(?,?,?,?)', u.id, msg.name, text, msg.at);
    broadcast({ type: 'chat', ...msg });
    return { ok: true };
  }
  fail(404, 'Not found');
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/') return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(fs.readFileSync(new URL('./public/index.html', import.meta.url)));
  let status = 200, out;
  try { out = await route(req, url); }
  catch (e) { status = e.status || 500; out = { error: e.status ? e.message : 'Server error' }; if (!e.status) console.error(e); }
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(out));
});
new WebSocketServer({ server, path: '/ws', maxPayload: 1024 }).on('connection', (ws, req) => {
  const q = new URL(req.url, 'http://x').searchParams;
  if (q.get('matchId') !== 'demo') return ws.close(1008, 'Unknown match');
  ws.on('error', () => {});
  ws.on('close', () => clients.delete(ws));
  // Backlog and subscribe run in one synchronous block, so no ball can fall between them.
  if (q.has('since')) for (const b of all('SELECT * FROM balls WHERE seq>? ORDER BY seq', Number(q.get('since')) || 0)) ws.send(JSON.stringify({ type: 'ball', ...b }));
  clients.add(ws);
});
server.listen(PORT, () => console.log('http://localhost:' + PORT));
setInterval(bowl, TICK);
