// Goftegoo server API. Runs inside a Cloudflare Worker (worker.js) and the local dev server (dev-server.js).
// It holds every API key, so no key ever reaches the phone.
//   OpenAI    -> speech to text for clips, and read-aloud
//   Claude    -> translation (Persian script, Finglish, English, cultural note)
//   Soniox    -> live two-way conversation; the phone gets a short-lived key from /api/live-key
import Anthropic from '@anthropic-ai/sdk';

const OPENAI = 'https://api.openai.com/v1';
const MAX_AUDIO_BYTES = 10 * 1024 * 1024; // ~10 min of compressed speech; OpenAI's own cap is 25 MB
const MAX_TEXT = 4000;

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

const hasPersianScript = (s) => /[؀-ۿ]/.test(s || '');

export async function handleApi(request, env) {
  const path = new URL(request.url).pathname;
  if (request.method !== 'POST') return json({ error: 'Use POST.' }, 405);
  if (env.APP_CODE && request.headers.get('x-app-code') !== env.APP_CODE) {
    return json({ error: 'bad_code', message: 'Wrong or missing access code. Set it in Settings.' }, 401);
  }
  const need = { '/api/transcribe': 'OPENAI_API_KEY', '/api/speak': 'OPENAI_API_KEY', '/api/translate': 'ANTHROPIC_API_KEY', '/api/live-key': 'SONIOX_API_KEY' }[path];
  if (!need) return json({ error: 'not_found' }, 404);
  if (!env.MOCK && !env[need]) return json({ error: 'no_key', message: `Server is missing ${need}.` }, 500);
  try {
    if (path === '/api/transcribe') return await transcribe(request, env);
    if (path === '/api/translate') return await translate(request, env);
    if (path === '/api/speak') return await speak(request, env);
    return await liveKey(env);
  } catch (e) {
    return json({ error: 'server', message: String(e && e.message || e) }, 502);
  }
}

// ---------- speech to text ----------
async function transcribe(request, env) {
  const form = await request.formData();
  const file = form.get('file');
  if (!file || typeof file === 'string') return json({ error: 'no_file', message: 'No audio received.' }, 400);
  if (file.size > MAX_AUDIO_BYTES) return json({ error: 'too_big', message: 'Audio is too long. Keep it under about 10 minutes.' }, 413);
  if (env.MOCK) return json({ text: 'سلام عزیزم، خوبی؟ چه خبر؟ دلم برات تنگ شده.', lang: 'fa' });

  // WhatsApp voice notes arrive as .opus; OpenAI accepts the same audio as .ogg.
  let name = file.name || 'audio.webm';
  if (/\.opus$/i.test(name)) name = name.replace(/\.opus$/i, '.ogg');

  const build = (withLangs) => {
    const f = new FormData();
    f.append('file', file, name);
    f.append('model', env.STT_MODEL || 'gpt-transcribe');
    f.append('prompt', 'Casual conversation in Iranian Persian (Tehrani colloquial) and/or English. Speakers often mix English words into Persian. Write Persian in Persian script.');
    if (withLangs) { f.append('languages[]', 'fa'); f.append('languages[]', 'en'); }
    return f;
  };
  let r = await openai(env, '/audio/transcriptions', build(true));
  if (r.status === 400) r = await openai(env, '/audio/transcriptions', build(false)); // in case language hints are refused
  const data = await r.json().catch(() => ({}));
  if (!r.ok) return json({ error: 'stt_failed', message: data?.error?.message || `Transcription failed (${r.status}).` }, 502);
  const text = (data.text || '').trim();
  const code = data.languages?.[0]?.code || data.language || '';
  const lang = /^(fa|fas|per|persian)/i.test(code) || hasPersianScript(text) ? 'fa' : 'en';
  return json({ text, lang });
}

// ---------- translation ----------
function systemPrompt(style) {
  const target = style === 'formal'
    ? 'polite, standard written Persian'
    : 'natural spoken Tehrani Persian, the way family talks at home (e.g. "میخوام" not "می‌خواهم")';
  return `You are a Persian (Farsi) and English interpreter for Iranian families.
The input is a transcript or typed text. It may be colloquial Tehrani Persian, Finglish (Persian typed in Latin letters, e.g. "chetori azizam"), English, or a mix.
Fill in these fields:
- "source": "fa" if the input is mainly Persian or Finglish, else "en".
- "persian": if source is fa, the input cleanly written in Persian script. Fix obvious speech-to-text mistakes but keep the speaker's own colloquial words. If source is en, translate it into ${target}.
- "finglish": the "persian" line in Latin letters the way Iranians actually text it (e.g. "salam, khoobi? che khabar?"), not academic transliteration.
- "english": natural English a native speaker would say, keeping tone and warmth. Translate idioms and taarof by meaning, not word for word.
- "note": one short plain-English sentence explaining an idiom, taarof, or cultural meaning if there is one worth knowing; otherwise "".`;
}

async function translate(request, env) {
  const body = await request.json().catch(() => ({}));
  const text = String(body.text || '').trim().slice(0, MAX_TEXT);
  if (!text) return json({ error: 'no_text', message: 'Nothing to translate.' }, 400);
  if (env.MOCK) {
    if (hasPersianScript(text) || body.hint === 'fa') {
      return json({ source: 'fa', persian: text, finglish: 'salam azizam, khoobi? che khabar? delam barat tang shode.', english: "Hi sweetheart, how are you? What's new? I've missed you.", note: '"Delam barat tang shode" literally means "my heart has become tight for you". It means "I miss you".' });
    }
    return json({ source: 'en', persian: 'سلام، منم دلم برات تنگ شده. کی میای؟', finglish: 'salam, manam delam barat tang shode. key miyay?', english: text, note: '' });
  }
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const msg = await client.beta.messages.create({
    model: env.TEXT_MODEL || 'claude-opus-5-5',
    max_tokens: 4000,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: TRANSLATION_SCHEMA } },
    // If the main model declines (rare), the API retries on a fallback model in the same call.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: systemPrompt(body.style),
    messages: [{ role: 'user', content: (body.hint ? `(Speech-to-text detected language: ${body.hint})\n` : '') + text }],
  });
  if (msg.stop_reason === 'refusal') return json({ error: 'refused', message: 'The translator declined this one.' }, 422);
  const block = msg.content.find((b) => b.type === 'text');
  let out;
  try { out = JSON.parse(block?.text || '{}'); } catch { out = {}; }
  return json({
    source: out.source === 'en' ? 'en' : 'fa',
    persian: String(out.persian || ''),
    finglish: String(out.finglish || ''),
    english: String(out.english || ''),
    note: String(out.note || ''),
  });
}

const TRANSLATION_SCHEMA = {
  type: 'object',
  properties: {
    source: { type: 'string', enum: ['fa', 'en'] },
    persian: { type: 'string' },
    finglish: { type: 'string' },
    english: { type: 'string' },
    note: { type: 'string' },
  },
  required: ['source', 'persian', 'finglish', 'english', 'note'],
  additionalProperties: false,
};

// ---------- live conversation: short-lived Soniox key ----------
async function liveKey(env) {
  if (env.MOCK) return json({ api_key: 'mock-temporary-key', model: 'stt-rt-v6' });
  const r = await fetch('https://api.soniox.com/v1/auth/temporary-api-key', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.SONIOX_API_KEY}`, 'content-type': 'application/json' },
    // Key only opens one stream, within 60 s, and that stream stops after 60 minutes.
    body: JSON.stringify({ usage_type: 'transcribe_websocket', expires_in_seconds: 60, single_use: true, max_session_duration_seconds: 3600, client_reference_id: 'goftegoo' }),
  });
  const data = await r.json().catch(() => ({}));
  const key = data.api_key || data.key || data.temporary_api_key;
  if (!r.ok || !key) return json({ error: 'live_key_failed', message: data.error_message || data.message || `Could not start live mode (${r.status}).` }, 502);
  return json({ api_key: key, model: env.LIVE_MODEL || 'stt-rt-v6' });
}

// ---------- text to speech ----------
async function speak(request, env) {
  const body = await request.json().catch(() => ({}));
  const text = String(body.text || '').trim().slice(0, 1500);
  if (!text) return json({ error: 'no_text' }, 400);
  if (env.MOCK) return new Response(silentWav(), { headers: { 'content-type': 'audio/wav' } });
  const r = await openai(env, '/audio/speech', JSON.stringify({
    model: env.TTS_MODEL || 'gpt-4o-mini-tts',
    voice: body.lang === 'fa' ? 'coral' : 'alloy',
    input: text,
    instructions: body.lang === 'fa'
      ? 'Speak warm, natural Persian with a Tehrani accent, at a relaxed pace.'
      : 'Speak warm, natural American English at a relaxed pace.',
    response_format: 'mp3',
  }), 'application/json');
  if (!r.ok) {
    const data = await r.json().catch(() => ({}));
    return json({ error: 'tts_failed', message: data?.error?.message || `Speech failed (${r.status}).` }, 502);
  }
  return new Response(r.body, { headers: { 'content-type': 'audio/mpeg' } });
}

function openai(env, path, body, contentType) {
  const headers = { authorization: `Bearer ${env.OPENAI_API_KEY}` };
  if (contentType) headers['content-type'] = contentType;
  return fetch(OPENAI + path, { method: 'POST', headers, body });
}

function silentWav() {
  const n = 800, buf = new ArrayBuffer(44 + n), v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
  w(36, 'data'); v.setUint32(40, n, true); for (let i = 0; i < n; i++) v.setUint8(44 + i, 128);
  return buf;
}
