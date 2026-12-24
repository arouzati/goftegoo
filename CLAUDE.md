# Goftegoo — notes for Claude Code

Persian <-> English transcribe and translate app. Owner: Amir Rouzati. He approves everything.

## Rules
1. Nothing goes live until Amir says so. Work on a branch, open a PR. Don't merge or deploy yourself.
2. Never commit API keys. Keys live in Cloudflare secrets or the phone's Settings.
3. Protect saved data. localStorage key `goftegoo.v1`. Change its shape only by adding a step to the end of `MIG` in `public/index.html`.
4. Bump `CACHE` in `public/sw.js` on every published change.
5. Plain and direct. Ask Amir one thing at a time.
6. Before the public launch, set `GUEST_CLEANUP = false` in `api.js`. Guests on a call get cleanup, notes and lessons only while testing (Amir, 2026-12-24).

## Layout
- `public/index.html` — the whole app (HTML, CSS, JS).
- `public/sw.js`, `public/manifest.json`, icons — home-screen app.
- `api.js` — `/api/transcribe` (Soniox files), `/api/translate` (Claude), `/api/speak` (Soniox TTS), `/api/live-key` (Soniox one-use key). Holds all keys.
- `worker.js` + `wrangler.toml` — Cloudflare Worker entry. `CallRoom` Durable Object (`/api/room/CODE`) passes call setup and subtitle lines between two phones; `/api/ice` gives STUN, plus TURN if `TURN_KEY_ID`/`TURN_KEY_TOKEN` are set.
- `dev-server.js` — local server (call rooms via the `ws` dev package). `MOCK=1` gives fake replies.

## Amir's decisions so far
- Cloud speech by default (accuracy over privacy). Local on-device mode later.
- Web app first, native iPhone later.
- Personal tool first. Monetization not decided. Ask, don't assume.
- Inspiration: the app Capy, which lacks Persian.
- Two keys only: Soniox (live, clip listening, read-aloud) and Claude (clip translation). No OpenAI (2026-12-15).
