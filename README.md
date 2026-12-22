# Krikbuzz Live
Needs Node 22.13+.

    npm install && npm test && npm start     # http://localhost:3000

Environment: `JWT_SECRET` (set it, or logins drop on restart), `GROQ_API_KEY` (optional; without it, template commentary, keyword Q&A and word-list moderation), `ADMIN_EMAIL` + `ADMIN_PASSWORD`, `DB_PATH`, `PORT`.

## Design
- **Reconnect:** `/ws?matchId=demo&since=N` sends every ball after N, then subscribes, in one synchronous block.
- **No invented stats:** the LLM only picks a question type; code computes every number.
- **Predictions:** only the next unstarted over is open; a unique index stops doubles; adjacent bucket scores 3.
- **At 100k fans:** one process's fan-out breaks first. Run several WebSocket nodes with Redis pub/sub, cache recent balls, and move to Postgres.

## Deploy
Use a host that keeps a long-running process (Render, Railway, Fly.io), with a persistent disk for `DB_PATH`. Not serverless.

## Not built
Redis scale-out, innings summary, push, PWA, voice.
