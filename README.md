# Goftegoo · گفتگو

Transcribe and translate Persian (Farsi) and English, both ways. Built for Iranian families.

Prototype. Not public yet.

## What it does

**Live** (first tab): put the phone between two people and tap the mic. Speak Persian or English. Each line shows what was said, with the translation underneath. ▶ reads a translation out loud. When you stop, the conversation is saved to History and can be shared as text.

**Clips**: record a clip, upload a voice note (WhatsApp `.opus`, `.m4a`, `.mp3`, `.wav`), or type. You get Persian script, Finglish and English, plus a short note when an idiom or taarof needs explaining.

**History**: everything stays on the phone (`localStorage`, key `goftegoo.v1`).

## Which service does what

| Job | Service | Why |
|---|---|---|
| Live conversation (listen + translate together) | Soniox `stt-rt-v6` | One stream, fast, two-way Persian ↔ English. |
| Listening to clips | Soniox `stt-async-v6` | Same engine family as Live. File is deleted right after. |
| Translating clips (Finglish, tone, notes) | Claude `claude-opus-5-6` | Best at nuance. Also cleans up live conversations afterward. `TEXT_MODEL` overrides it. |
| Reading lines out loud | Soniox `tts-rt-v2` | Speaks Persian. Claude has no voice. |

All keys stay on the server (a Cloudflare Worker). The phone gets a one-use Soniox key that expires in 60 seconds. Claude translation uses the API's automatic fallback if the main model declines a request.

## Try it on your computer

```
npm install
MOCK=1 node dev-server.js        # fake replies, free
```

Real keys:

```
ANTHROPIC_API_KEY=... SONIOX_API_KEY=... node dev-server.js
```

Open http://localhost:8787. Node 18 or newer. The mic needs `localhost` or https.

## Put it online (Cloudflare Worker, free tier)

```
npm install
npx wrangler login
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put SONIOX_API_KEY
npx wrangler secret put APP_CODE      # family types this in Settings
npx wrangler deploy
```

Then open the `*.workers.dev` link on the iPhone and choose Share > Add to Home Screen.

## Known limits

- Tested only with fake replies. Typed translation confirmed on a real phone (2026-12-14). Live, clip listening and read-aloud not yet tested for real.
- Live mode stops if the screen locks (web apps can't record in the background on iPhone).
- In live mode, a translation that arrives very late can land on the wrong line.
- Live lines don't get Finglish or cultural notes yet. Only clips do.
- Local (on-device) mode and the native iPhone app are later.
