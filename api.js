// Goftegoo server API. Runs inside a Cloudflare Worker (worker.js) and the local dev server (dev-server.js).
// It holds every API key, so no key ever reaches the phone.
//   Soniox    -> listening (live and clips) and read-aloud; live mode gets a short-lived key from /api/live-key
//   Claude    -> translation of clips (Persian script, Finglish, English, cultural note)
import Anthropic from '@anthropic-ai/sdk';

const MAX_AUDIO_BYTES = 10 * 1024 * 1024; // ~10 min of compressed speech
const MAX_TEXT = 4000;

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

const hasPersianScript = (s) => /[؀-ۿ]/.test(s || '');
// The user's own words ("Grandma = مامان‌جان"): used in their translations only, both ways.
const cleanWords = (w) => (Array.isArray(w) ? w : []).slice(0, 50).map((x) => ({ from: String((x && x.from) || '').slice(0, 60).trim(), to: String((x && x.to) || '').slice(0, 60).trim() })).filter((x) => x.from && x.to);
const wordsNote = (w) => (w.length ? `The user's own words. Always translate these this way, in both directions, and spell them this way in Finglish too: ${w.map((x) => `"${x.from}" = "${x.to}"`).join('; ')}.\n` : '');

// ---------- call pass ----------
// The caller's link carries a pass, so the person they invite needs no access code.
// A pass names one call code and runs out after PASS_HOURS. It is signed with a key the guest can't guess
// (PASS_SECRET if set, else one made from the server's API keys), never with APP_CODE alone: a link holds the
// call code, time and signature, so a pass signed with a short code would let anyone test codes on their own computer.
// It opens only what joining needs: that call's room, /api/ice and /api/live-key.
// GUEST_CLEANUP: while testing, a guest's pass also opens /api/polish, so the person invited gets the
// cleanup, cultural notes and lesson after the call too (on Amir's Claude credit).
// TURN THIS OFF (false) BEFORE THE PUBLIC LAUNCH. Amir decided 2026-12-24: on for testing only.
const GUEST_CLEANUP = true;
const PASS_HOURS = 3;
const ROOM_RE = /^[A-Za-z0-9]{4,12}$/;
async function passKey(env) {
  const enc = new TextEncoder();
  // The API keys are long and random, so a key made from them can't be guessed. APP_CODE is mixed in so
  // a new access code also ends the passes already handed out. Changing a key ends them too (3 hours at most).
  const raw = env.PASS_SECRET || ['goftegoo-pass-v2', env.SONIOX_API_KEY || '', env.ANTHROPIC_API_KEY || '', env.APP_CODE].join('\n');
  return crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', enc.encode(raw)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
async function sign(env, msg) {
  const enc = new TextEncoder();
  const key = await passKey(env);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
  return btoa(String.fromCharCode(...sig)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function makePass(env, room) {
  const exp = Math.floor(Date.now() / 1000) + PASS_HOURS * 3600;
  return `${exp}.${await sign(env, `call:${room.toUpperCase()}:${exp}`)}`;
}
async function passOk(env, room, pass) {
  const [exp, sig] = String(pass || '').split('.');
  if (!ROOM_RE.test(room || '') || !/^\d+$/.test(exp || '') || !sig || Number(exp) < Date.now() / 1000) return false;
  return same(sig, await sign(env, `call:${room.toUpperCase()}:${exp}`));
}
function same(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const codeOk = (env, request) => !env.APP_CODE || request.headers.get('x-app-code') === env.APP_CODE;
const guestOk = (env, request) => passOk(env, request.headers.get('x-call-room'), request.headers.get('x-call-pass'));
const badCode = () => json({ error: 'bad_code', message: 'Wrong or missing access code. Set it in Settings.' }, 401);

export async function handleApi(request, env) {
  const path = new URL(request.url).pathname;
  if (request.method !== 'POST') return json({ error: 'Use POST.' }, 405);
  if (!codeOk(env, request)) {
    const guest = (path === '/api/live-key' || path === '/api/polish') && await guestOk(env, request);
    if (!guest) return badCode();
    if (path === '/api/polish' && !GUEST_CLEANUP) return json({ error: 'guest_off', message: 'Cleanup after a call needs the access code.' }, 403);
  }
  if (path === '/api/call-pass') {
    const { room } = await request.json().catch(() => ({}));
    if (!ROOM_RE.test(room || '')) return json({ error: 'bad_room' }, 400);
    return json({ pass: env.APP_CODE ? await makePass(env, room) : '' });
  }
  const need = { '/api/transcribe': 'SONIOX_API_KEY', '/api/speak': 'SONIOX_API_KEY', '/api/translate': 'ANTHROPIC_API_KEY', '/api/finglish': 'ANTHROPIC_API_KEY', '/api/polish': 'ANTHROPIC_API_KEY', '/api/live-key': 'SONIOX_API_KEY' }[path];
  if (!need) return json({ error: 'not_found' }, 404);
  if (!env.MOCK && !env[need]) return json({ error: 'no_key', message: `Server is missing ${need}.` }, 500);
  try {
    if (path === '/api/transcribe') return await transcribe(request, env);
    if (path === '/api/translate') return await translate(request, env);
    if (path === '/api/speak') return await speak(request, env);
    if (path === '/api/finglish') return await finglish(request, env);
    if (path === '/api/polish') return await polish(request, env);
    return await liveKey(env);
  } catch (e) {
    return json({ error: 'server', message: String(e && e.message || e) }, 502);
  }
}

// ---------- calls ----------
// A WebSocket can't send headers, so the access code (?c=) or this call's pass (?p=) rides in the URL.
export async function roomCheck(url, request, env) {
  if (request.headers.get('upgrade') !== 'websocket') return json({ error: 'Use a WebSocket.' }, 426);
  if (!/^\/api\/room\/[A-Za-z0-9]{4,12}$/.test(url.pathname)) return json({ error: 'bad_room' }, 400);
  const room = url.pathname.slice('/api/room/'.length);
  if (env.APP_CODE && url.searchParams.get('c') !== env.APP_CODE && !(await passOk(env, room, url.searchParams.get('p')))) return json({ error: 'bad_code', message: 'Wrong or missing access code.' }, 401);
  return null;
}
// Addresses the two phones use to reach each other. STUN is enough on most Wi-Fi.
// On mobile data a relay (TURN) is often needed: set TURN_KEY_ID and TURN_KEY_TOKEN (Cloudflare Realtime TURN).
export async function iceServers(request, env) {
  if (request.method !== 'POST') return json({ error: 'Use POST.' }, 405);
  if (!codeOk(env, request) && !(await guestOk(env, request))) return badCode();
  const stun = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
  if (env.MOCK || !env.TURN_KEY_ID || !env.TURN_KEY_TOKEN) return json({ iceServers: stun, relay: false });
  try {
    const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.TURN_KEY_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ttl: 4 * 3600 }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !Array.isArray(d.iceServers)) return json({ iceServers: stun, relay: false });
    return json({ iceServers: d.iceServers, relay: true });
  } catch { return json({ iceServers: stun, relay: false }); }
}

// ---------- speech to text ----------
async function transcribe(request, env) {
  const form = await request.formData();
  const file = form.get('file');
  if (!file || typeof file === 'string') return json({ error: 'no_file', message: 'No audio received.' }, 400);
  if (file.size > MAX_AUDIO_BYTES) return json({ error: 'too_big', message: 'Audio is too long. Keep it under about 10 minutes.' }, 413);
  if (env.MOCK) return json({ text: 'سلام عزیزم، خوبی؟ چه خبر؟ دلم برات تنگ شده.', lang: 'fa' });

  // WhatsApp voice notes arrive as .opus; Soniox reads the same audio as .ogg.
  let name = file.name || 'audio.webm';
  if (/\.opus$/i.test(name)) name = name.replace(/\.opus$/i, '.ogg');

  // Soniox file transcription: upload, start, wait, read, then delete both so nothing is kept.
  const up = new FormData();
  up.append('file', file, name);
  const fileRes = await soniox(env, '/v1/files', { method: 'POST', body: up });
  if (!fileRes.ok) return json({ error: 'stt_failed', message: fileRes.error }, 502);
  const fileId = fileRes.data.id;
  let trId = null;
  try {
    const tr = await soniox(env, '/v1/transcriptions', { method: 'POST', json: {
      model: env.STT_MODEL || 'stt-async-v6',
      file_id: fileId,
      language_hints: ['fa', 'en'],
      enable_language_identification: true,
      client_reference_id: 'goftegoo-clip',
    } });
    if (!tr.ok) return json({ error: 'stt_failed', message: tr.error }, 502);
    trId = tr.data.id;
    const deadline = Date.now() + 120000;
    for (;;) {
      const st = await soniox(env, `/v1/transcriptions/${trId}`);
      if (!st.ok) return json({ error: 'stt_failed', message: st.error }, 502);
      if (st.data.status === 'completed') break;
      if (st.data.status === 'error') return json({ error: 'stt_failed', message: st.data.error_message || 'Transcription failed.' }, 502);
      if (Date.now() > deadline) return json({ error: 'stt_timeout', message: 'Transcription took too long. Try a shorter clip.' }, 504);
      await new Promise((r) => setTimeout(r, 1000));
    }
    const tx = await soniox(env, `/v1/transcriptions/${trId}/transcript`);
    if (!tx.ok) return json({ error: 'stt_failed', message: tx.error }, 502);
    const tokens = tx.data.tokens || [];
    const text = (tx.data.text || tokens.map((t) => t.text).join('')).trim();
    // Language of the clip = the language most of its words are in.
    const count = {};
    for (const t of tokens) if (t.language) count[t.language] = (count[t.language] || 0) + t.text.length;
    const top = Object.entries(count).sort((x, y) => y[1] - x[1])[0]?.[0];
    const lang = top === 'fa' || (!top && hasPersianScript(text)) ? 'fa' : 'en';
    return json({ text, lang });
  } finally {
    if (trId) await soniox(env, `/v1/transcriptions/${trId}`, { method: 'DELETE' }).catch(() => {});
    await soniox(env, `/v1/files/${fileId}`, { method: 'DELETE' }).catch(() => {});
  }
}

async function soniox(env, path, { method = 'GET', json: body, body: raw } = {}, host = 'https://api.soniox.com') {
  const headers = { authorization: `Bearer ${env.SONIOX_API_KEY}` };
  if (body) headers['content-type'] = 'application/json';
  const r = await fetch(host + path, { method, headers, body: body ? JSON.stringify(body) : raw });
  if (method === 'DELETE') return { ok: r.ok };
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, data, error: data.error_message || data.message || `Soniox error ${r.status}` };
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
- "persian": if source is fa, the input cleanly written in Persian script. Fix obvious speech-to-text mistakes but keep the speaker's own colloquial words. If source is en, translate it faithfully into ${target}: keep every person, object, place and number, and do not add, drop or reinterpret meaning.
- "finglish": the "persian" line in Latin letters the way Iranians actually text it (e.g. "salam, khoobi? che khabar?"), not academic transliteration.
- "english": natural English a native speaker would say, keeping tone and warmth. Be faithful: keep every person, object, place and number, and do not add, drop or reinterpret meaning. Only idioms and taarof are translated by meaning, not word for word.
- "english_sound": the "english" line written in Persian letters the way it sounds, so a Persian speaker can say it out loud (e.g. "How are you?" -> "هاو آر یو؟"). Simple, common spellings, not phonetic symbols.
- "note": one short plain-English sentence explaining an idiom, taarof, or cultural meaning if there is one worth knowing; otherwise "".`;
}

async function translate(request, env) {
  const body = await request.json().catch(() => ({}));
  const text = String(body.text || '').trim().slice(0, MAX_TEXT);
  if (!text) return json({ error: 'no_text', message: 'Nothing to translate.' }, 400);
  if (env.MOCK) {
    if (hasPersianScript(text) || body.hint === 'fa') {
      return json({ source: 'fa', persian: text, finglish: 'salam azizam, khoobi? che khabar? delam barat tang shode.', english: "Hi sweetheart, how are you? What's new? I've missed you.", english_sound: 'های سویت‌هارت، هاو آر یو؟', note: '"Delam barat tang shode" literally means "my heart has become tight for you". It means "I miss you".' });
    }
    return json({ source: 'en', persian: 'سلام، منم دلم برات تنگ شده. کی میای؟', finglish: 'salam, manam delam barat tang shode. key miyay?', english: text, english_sound: 'هاو آر یو؟', note: '' });
  }
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const msg = await client.beta.messages.create({
    model: env.TEXT_MODEL || 'claude-opus-5-6',
    max_tokens: 16000,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: TRANSLATION_SCHEMA } },
    // If the main model declines (rare), the API retries on a fallback model in the same call.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: systemPrompt(body.style),
    messages: [{ role: 'user', content: wordsNote(cleanWords(body.words)) + (body.hint ? `(Speech-to-text detected language: ${body.hint})\n` : '') + text }],
  });
  if (msg.stop_reason === 'refusal') return json({ error: 'refused', message: 'The translator declined this one.' }, 422);
  const reply = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  let out;
  try { out = JSON.parse(reply || '{}'); } catch { out = {}; }
  if (!String(out.persian || '').trim() && !String(out.english || '').trim()) {
    console.log('empty translation', JSON.stringify({ stop: msg.stop_reason, model: msg.model, types: msg.content.map((b) => b.type), text: reply.slice(0, 300) }));
    return json({ error: 'empty', message: `Translation came back empty (${msg.stop_reason}). Try again.` }, 502);
  }
  return json({
    source: out.source === 'en' ? 'en' : 'fa',
    persian: String(out.persian || ''),
    finglish: String(out.finglish || ''),
    english: String(out.english || ''),
    english_sound: String(out.english_sound || ''),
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
    english_sound: { type: 'string' },
    note: { type: 'string' },
  },
  required: ['source', 'persian', 'finglish', 'english', 'english_sound', 'note'],
  additionalProperties: false,
};

// ---------- learner lines for a finished live conversation ----------
// For each line: Finglish of the Persian side, and the English side written in Persian letters as it sounds.
async function finglish(request, env) {
  const body = await request.json().catch(() => ({}));
  const clip = (a) => (Array.isArray(a) ? a : []).slice(0, 300).map((l) => String(l || '').slice(0, 1000));
  const lines = clip(body.lines), english = clip(body.english);
  if (!lines.length) return json({ finglish: [], sounds: [] });
  if (env.MOCK) return json({
    finglish: lines.map((l) => (hasPersianScript(l) ? 'finglish: ' + l.length + ' chars' : '')),
    sounds: lines.map((_, i) => (english[i] ? 'صدا ' + english[i].length : '')),
  });
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const arr = { type: 'array', items: { type: 'string' } };
  const msg = await client.beta.messages.create({
    model: env.TEXT_MODEL || 'claude-opus-5-6',
    max_tokens: 16000,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: {
      type: 'object', properties: { finglish: arr, sounds: arr }, required: ['finglish', 'sounds'], additionalProperties: false,
    } } },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: 'You help Persian and English learners. You get a numbered list of lines from a spoken conversation, each with a Persian side (FA) and an English side (EN). Return two arrays, each with exactly one entry per input line, in the same order:\n- "finglish": the FA side in Latin letters the way Iranians actually text it (e.g. "salam, khoobi? che khabar?"), not academic transliteration. Keep the speaker\'s own colloquial words.\n- "sounds": the EN side written in Persian letters the way it sounds, so a Persian speaker can say it out loud (e.g. "How are you?" -> "هاو آر یو؟"). Simple, common spellings.\nReturn "" for an empty side.',
    messages: [{ role: 'user', content: lines.map((l, i) => `${i + 1}. FA: ${l}\n   EN: ${english[i] || ''}`).join('\n') }],
  });
  if (msg.stop_reason === 'refusal') return json({ error: 'refused', message: 'Could not add Finglish.' }, 422);
  let out = {};
  try { out = JSON.parse(msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('') || '{}'); } catch {}
  const f = Array.isArray(out.finglish) ? out.finglish : [], so = Array.isArray(out.sounds) ? out.sounds : [];
  return json({ finglish: lines.map((_, i) => String(f[i] || '')), sounds: lines.map((_, i) => String(so[i] || '')) });
}

// ---------- cleanup of a finished live conversation ----------
// Claude reads the whole conversation and, for each line: fixes clear mishearings, rejoins a sentence the
// listener cut in two, redoes the translation with full context, and adds Finglish and English sounds.
// It also adds a short cultural note where one helps (both languages) and scores each line for the after-call lesson.
// Long conversations go in chunks of CHUNK lines, in parallel; each chunk still sees the whole conversation.
const CHUNK = 30;
const POLISH_SYSTEM = `You clean up a live speech-to-text transcript of a spoken conversation, usually an Iranian family or friends talking in Persian (Farsi) and English, often switching language mid-sentence.
The recogniser makes mistakes. Common ones: Persian words or names heard as odd English ("Share me in Syria", "R-O-M-I-D"), English heard as a similar-sounding phrase that makes no sense ("Thank you for the coffee table, Grandma. If it's perfectly." was really "...It fits perfectly."), a sentence cut into two lines where the speaker switched language (the next line then starts with "?" or the rest of the sentence), and translations attached to the wrong line.
You get the whole conversation, numbered, with speaker numbers when known, and a list of names the user expects. Return one entry for each line in the requested range, in order:
- "text": what the person actually said, in their own words and their own mix of languages. Fix only clear recognition mistakes, using the conversation and the names list (spell names as the list does; write Persian that was heard as nonsense English in Persian script). Keep filler words. When words make no sense as heard and a similar-sounding phrase fits the conversation, use that phrase. When a line makes sense as heard, keep it exactly as it is.
- "lang": "fa" if the line is mostly Persian, else "en".
- "translation": the whole line, after your fixes, in the other language: natural spoken Tehrani Persian, or natural English. Be faithful. Say what the speaker said, with every person, object, place and number in it ("coffee table" is "میز جلومبلی", not "dinner table"). Do not add, drop or reinterpret meaning. Only idioms and taarof are translated by meaning instead of word for word. Ignore the "heard translation"; it is often wrong.
- "finglish": the Persian side (the text if lang is fa, else the translation) in Latin letters the way Iranians actually text it (e.g. "salam, khoobi?"), not academic transliteration.
- "sounds": the English side (the text if lang is en, else the translation) written in Persian letters the way it sounds, so a Persian speaker can say it (e.g. "How are you?" -> "هاو آر یو؟").
- "note_en": usually "". Fill it only when a learner would miss something that the translation alone does not show: taarof (ritual offers and refusals, "ghorboonet beram", "befarmayid", "ghabel nadare"), an idiom or proverb, a kinship or respect word (khaleh vs ammeh, "jan", "mamanjan"), a religious or everyday set phrase ("inshallah", "khasteh nabashid", "salamati"), a line of poetry or a famous saying, or English slang or an idiom a Persian speaker would not get. One or two short sentences in plain English: what it really means and when people say it. Do not repeat the translation. For poetry, name the poet only if you are sure, and never swap in a different, better-known verse.
- "note_fa": the same note in simple, everyday Persian, for a Persian speaker learning English. "" when note_en is "".
- "learn": 0 to 3, how worth learning this line is for someone learning the other language. 3: a short, common, reusable line (greetings, feelings, family talk, taarof, everyday questions). 2: useful but more specific. 1: one-off details. 0: fillers, names only, broken or very long lines.
- "drop": false, except: when a line is clearly the unfinished rest of the line just before it, by the same speaker, put the joined sentence in the earlier line's fields and give this line "drop": true, "learn": 0 and the other fields "". Never join lines from different speakers. The first line of the range is never dropped.`;

// Longest conversation the cleanup reads. Lines past this stay as first heard.
const POLISH_MAX = 1500;
async function polish(request, env) {
  const body = await request.json().catch(() => ({}));
  // The app sends "chunks": the starts of the CHUNK-line ranges it still needs. Each range succeeds or
  // fails on its own, so a retry only pays for the ranges that failed. Without "chunks" (an app that
  // has not updated yet), the old all-or-nothing reply, capped at 300 lines as before.
  const byChunk = Array.isArray(body.chunks);
  const lines = (Array.isArray(body.lines) ? body.lines : []).slice(0, byChunk ? POLISH_MAX : 300).map((l) => ({
    lang: l && l.lang === 'en' ? 'en' : 'fa', orig: String((l && l.orig) || '').slice(0, 2000), tr: String((l && l.tr) || '').slice(0, 2000), speaker: String((l && l.speaker) || '').slice(0, 10),
  }));
  const names = (Array.isArray(body.names) ? body.names : []).slice(0, 100).map((n) => String(n).slice(0, 60)).filter(Boolean);
  const words = cleanWords(body.words);
  if (!lines.length) return json(byChunk ? { parts: [], failed: [] } : { lines: [] });
  if (env.MOCK) {
    // Rejoin a line that starts with "?" onto the one before, like the real cleanup does.
    const all = lines.map((l, i) => {
      const next = lines[i + 1], joinNext = next && /^\s*[?؟]/.test(next.orig);
      if (i > 0 && /^\s*[?؟]/.test(l.orig)) return { text: '', lang: l.lang, translation: '', finglish: '', sounds: '', note_en: '', note_fa: '', learn: 0, drop: true };
      const text = joinNext ? l.orig + next.orig.trim() : l.orig;
      const taarof = /قربون|ghorboon|befarma|بفرما/i.test(text);
      return { text, lang: l.lang, translation: l.tr || 'mock translation', finglish: l.lang === 'fa' ? 'finglish: ' + text.length : 'fing', sounds: 'صدا',
        note_en: taarof ? 'Taarof: a warm, ritual politeness. It is not meant literally.' : '', note_fa: taarof ? 'تعارف: ادب گرم و رسمی. معنی تحت‌اللفظی ندارد.' : '',
        learn: text.length < 60 ? 3 - (i % 3) : 1, drop: false };
    });
    if (!byChunk) return json({ lines: all });
    // MOCK_FAIL=N: the range starting at line N fails, to test retries.
    const fail = env.MOCK_FAIL === undefined ? -1 : Number(env.MOCK_FAIL);
    const want = body.chunks.map(Number).filter((a) => a >= 0 && a < lines.length && a % CHUNK === 0);
    return json({ parts: want.filter((a) => a !== fail).map((a) => ({ from: a, lines: all.slice(a, a + CHUNK) })), failed: want.filter((a) => a === fail) });
  }
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const transcript = lines.map((l, i) => `${i + 1}.${l.speaker ? ` [speaker ${l.speaker}]` : ''} (${l.lang}) ${l.orig}\n   heard translation: ${l.tr}`).join('\n');
  const item = {
    type: 'object',
    properties: { text: { type: 'string' }, lang: { type: 'string', enum: ['fa', 'en'] }, translation: { type: 'string' }, finglish: { type: 'string' }, sounds: { type: 'string' }, note_en: { type: 'string' }, note_fa: { type: 'string' }, learn: { type: 'integer' }, drop: { type: 'boolean' } },
    required: ['text', 'lang', 'translation', 'finglish', 'sounds', 'note_en', 'note_fa', 'learn', 'drop'], additionalProperties: false,
  };
  const chunk = async (a, b) => {
    const msg = await client.beta.messages.create({
      model: env.TEXT_MODEL || 'claude-opus-5-6',
      max_tokens: 16000,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: { type: 'object', properties: { lines: { type: 'array', items: item } }, required: ['lines'], additionalProperties: false } } },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: POLISH_SYSTEM,
      messages: [{ role: 'user', content: `${wordsNote(words)}Names to expect: ${names.join(', ') || '(none)'}\n\nConversation:\n${transcript}\n\nReturn exactly ${b - a} entries, for lines ${a + 1} to ${b}.` }],
    });
    if (msg.stop_reason !== 'end_turn') throw new Error(`Cleanup stopped: ${msg.stop_reason}.`);
    let out = {};
    try { out = JSON.parse(msg.content.filter((x) => x.type === 'text').map((x) => x.text).join('') || '{}'); } catch {}
    const got = Array.isArray(out.lines) ? out.lines : [];
    if (got.length !== b - a) throw new Error(`Cleanup returned ${got.length} lines for ${b - a}.`);
    return got.map((r, k) => ({
      text: String(r.text || ''), lang: r.lang === 'en' ? 'en' : 'fa', translation: String(r.translation || ''),
      finglish: String(r.finglish || ''), sounds: String(r.sounds || ''), note_en: String(r.note_en || ''), note_fa: String(r.note_fa || ''),
      learn: Math.max(0, Math.min(3, Math.round(Number(r.learn) || 0))), drop: k > 0 && r.drop === true,
    }));
  };
  const ranges = [];
  for (let a = 0; a < lines.length; a += CHUNK) ranges.push([a, Math.min(a + CHUNK, lines.length)]);
  if (!byChunk) return json({ lines: (await Promise.all(ranges.map(([a, b]) => chunk(a, b)))).flat() });
  const want = new Set(body.chunks.map(Number));
  const todo = ranges.filter(([a]) => want.has(a));
  const done = await Promise.allSettled(todo.map(([a, b]) => chunk(a, b)));
  const parts = [], failed = [];
  done.forEach((d, k) => {
    if (d.status === 'fulfilled') parts.push({ from: todo[k][0], lines: d.value });
    else { failed.push(todo[k][0]); console.log('cleanup range failed', todo[k][0], String(d.reason?.message || d.reason).slice(0, 200)); }
  });
  return json({ parts, failed });
}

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

// ---------- text to speech (Soniox) ----------
async function speak(request, env) {
  const body = await request.json().catch(() => ({}));
  const text = String(body.text || '').trim().slice(0, 1500);
  if (!text) return json({ error: 'no_text' }, 400);
  if (env.MOCK) return new Response(silentWav(), { headers: { 'content-type': 'audio/wav' } });
  const r = await fetch('https://tts-rt.soniox.com/tts', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.SONIOX_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: env.TTS_MODEL || 'tts-rt-v2',
      voice: env.TTS_VOICE || 'Adrian',
      language: body.lang === 'fa' ? 'fa' : 'en',
      audio_format: 'mp3',
      text,
      client_reference_id: 'goftegoo-speak',
    }),
  });
  if (!r.ok) {
    const data = await r.json().catch(() => ({}));
    return json({ error: 'tts_failed', message: data.error_message || data.message || `Speech failed (${r.status}).` }, 502);
  }
  return new Response(r.body, { headers: { 'content-type': 'audio/mpeg' } });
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
