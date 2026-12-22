import test from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

const H = 'http://localhost:3999', M = H + '/api/matches/demo';
test('contract', async t => {
  const s = spawn('node', ['server.js'], { env: { ...process.env, PORT: 3999, DB_PATH: ':memory:', GROQ_API_KEY: '' } });
  t.after(() => s.kill());
  await new Promise(r => s.stdout.once('data', r));
  const post = (u, b, token) => fetch(u, { method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify(b) });
  const { token } = await (await post(H + '/api/auth/signup', { email: 'a@b.co', password: 'secret1', name: 'A' })).json();
  const { openOver: o } = await (await fetch(M)).json();
  const pick = { innings: o.innings, over: o.over, bucket: '6-10' };
  assert.equal((await post(M + '/predictions', pick, token)).status, 200);
  assert.equal((await post(M + '/predictions', pick, token)).status, 409);
  assert.equal((await post(M + '/simulate', {}, token)).status, 403);
  assert.equal((await post(M + '/chat', { text: 'you idiot' }, token)).status, 422);
  for (let i = 0; i < 4; i++) assert.equal((await post(M + '/chat', { text: 'go' }, token)).status, 200);
  assert.equal((await post(M + '/chat', { text: 'go' }, token)).status, 429);
  await new Promise(r => setTimeout(r, 5500));
  const seqs = [];
  await Promise.all(Array.from({ length: 50 }, () => new Promise(res => {
    const w = new WebSocket('ws://localhost:3999/ws?matchId=demo&since=0'), got = [];
    w.on('message', d => { const m = JSON.parse(d); if (m.type === 'ball' && got.push(m.seq) === 3) { seqs.push(got); w.close(); res(); } });
  })));
  assert.equal(seqs.length, 50);
  for (const g of seqs) assert.deepEqual(g, [1, 2, 3]);
  const { answer } = await (await post(M + '/ask', { question: 'What did Kohli score in 2019?' }, token)).json();
  assert.match(answer, /can't answer/);
});
