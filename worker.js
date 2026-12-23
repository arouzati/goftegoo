// Cloudflare Worker entry. Serves the app from ./public, the /api/* routes from api.js,
// and the call rooms (/api/room/CODE) that let two phones find each other.
import { DurableObject } from 'cloudflare:workers';
import { handleApi, iceServers, roomCheck } from './api.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/room/')) {
      const bad = await roomCheck(url, request, env);
      if (bad) return bad;
      const code = url.pathname.slice('/api/room/'.length).toUpperCase();
      return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(request);
    }
    if (url.pathname === '/api/ice') return iceServers(request, env);
    if (url.pathname.startsWith('/api/')) return handleApi(request, env);
    return env.ASSETS.fetch(request);
  },
};

// One room per call code. It only passes messages between the two phones in the call
// (connection setup and subtitles). Audio goes phone to phone, not through here. Nothing is stored.
export class CallRoom extends DurableObject {
  async fetch() {
    const open = this.ctx.getWebSockets();
    if (open.length >= 2) return new Response('This call already has two people.', { status: 409 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]); // hibernation API: no charge while the room is quiet
    for (const ws of open) ws.send(JSON.stringify({ type: 'peer-joined' }));
    pair[1].send(JSON.stringify({ type: 'hello', others: open.length }));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  webSocketMessage(ws, msg) {
    for (const other of this.ctx.getWebSockets()) if (other !== ws) try { other.send(msg); } catch {}
  }
  webSocketClose(ws) {
    for (const other of this.ctx.getWebSockets()) if (other !== ws) try { other.send(JSON.stringify({ type: 'peer-left' })); } catch {}
    try { ws.close(); } catch {}
  }
  webSocketError(ws) { this.webSocketClose(ws); }
}
