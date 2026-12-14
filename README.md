# Goftegoo · گفتگو

Transcribe and translate Persian (Farsi) and English, both ways. Built for Iranian families.

Prototype. Not public yet.

## What works now (clip mode)

- Tap the mic, speak Persian or English, tap again. Or upload a voice note (WhatsApp `.opus`, `.m4a`, `.mp3`, `.wav`).
- You get three lines: Persian script, Finglish, English. Plus a short note when an idiom or taarof needs explaining.
- ▶ plays each line out loud.
- Talk tab: two people, one phone. The translation is read out for the other person.
- Type text too (English, Persian or Finglish).
- History stays on the phone (`localStorage`, key `goftegoo.v1`).

Uses OpenAI: `gpt-transcribe` (speech to text), `gpt-5-mini` (translation), `gpt-4o-mini-tts` (playback). Models can be swapped with env vars.

## Try it on your computer

```
MOCK=1 node dev-server.js                     # fake replies, free
OPENAI_API_KEY=sk-... node dev-server.js      # real API
```

Open http://localhost:8787. Node 18 or newer. No install step.

## Put it online (Cloudflare Worker, free tier)

The Worker serves the app and keeps the OpenAI key off the phone.

```
npx wrangler login
npx wrangler secret put OPENAI_API_KEY
npx wrangler secret put APP_CODE      # family types this in Settings
npx wrangler deploy
```

## Not done yet

- Merge with the Soniox live-conversation v1 (from another chat).
- Never run against the real OpenAI API. Only tested with mock replies.
- Local (on-device) mode. Native iPhone app.
