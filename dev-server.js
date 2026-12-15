// Local dev server: same app and API as the Worker, no Cloudflare needed.
//   SONIOX_API_KEY=... ANTHROPIC_API_KEY=... node dev-server.js   (real API)
//   MOCK=1 node dev-server.js                     (fake replies, free)
// Open http://localhost:8787
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleApi } from './api.js';

const root = join(fileURLToPath(new URL('.', import.meta.url)), 'public');
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const env = { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, SONIOX_API_KEY: process.env.SONIOX_API_KEY, LIVE_MODEL: process.env.LIVE_MODEL, APP_CODE: process.env.APP_CODE, MOCK: process.env.MOCK, STT_MODEL: process.env.STT_MODEL, TEXT_MODEL: process.env.TEXT_MODEL, TTS_MODEL: process.env.TTS_MODEL, TTS_VOICE: process.env.TTS_VOICE };
const port = Number(process.env.PORT || 8787);

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  if (url.pathname.startsWith('/api/')) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const request = new Request(url, { method: req.method, headers: req.headers, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined });
    const r = await handleApi(request, env);
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
    return;
  }
  const file = normalize(join(root, url.pathname === '/' ? 'index.html' : url.pathname));
  if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch { res.writeHead(404).end('Not found'); }
}).listen(port, () => console.log(`Goftegoo on http://localhost:${port}${env.MOCK ? ' (mock)' : ''}`));
