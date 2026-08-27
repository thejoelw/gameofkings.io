/**
 * Game of Kings server.
 *
 * Phase 0: enough to prove the toolchain — a health endpoint and a WebSocket that
 * completes a handshake. Phase 2 replaces the body of this with the real hub: SQLite
 * store, nonce-challenge auth, module dispatch, and server-authoritative clocks.
 *
 * Static assets are served by Caddy in production (see `ops/`), so this process only
 * ever answers `/api/*` and `/ws`.
 */

import { PROTOCOL_VERSION } from '@gok/shared';
import { getBoard } from '@gok/engine';

const PORT = Number(Deno.env.get('GOK_PORT') ?? 8787);
const HOST = Deno.env.get('GOK_HOST') ?? '127.0.0.1';

const startedAt = Date.now();

function handleWebSocket(req: Request): Response {
  const { socket, response } = Deno.upgradeWebSocket(req);

  socket.addEventListener('open', () => {
    // Phase 2: this becomes the nonce challenge the client must sign.
    socket.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION }));
  });

  socket.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return;
    try {
      const msg = JSON.parse(event.data);
      if (msg?.type === 'ping') {
        socket.send(JSON.stringify({ type: 'pong', at: Date.now() }));
      }
    } catch (err) {
      console.error('malformed packet', err);
    }
  });

  socket.addEventListener('error', (event) => console.error('socket error', event));

  return response;
}

const handler = (req: Request): Response => {
  const url = new URL(req.url);

  if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
    return handleWebSocket(req);
  }

  if (url.pathname === '/api/health') {
    return Response.json({
      ok: true,
      protocol: PROTOCOL_VERSION,
      uptimeMs: Date.now() - startedAt,
      // Touching the engine here makes a broken workspace import fail loudly at boot
      // rather than on the first move of a real game.
      boards: [2, 3, 4, 5, 6].map((r) => ({ radius: r, cells: getBoard(r).size })),
    });
  }

  return new Response('Not found', { status: 404 });
};

if (import.meta.main) {
  Deno.serve({ port: PORT, hostname: HOST }, handler);
  console.log(`game-of-kings server listening on http://${HOST}:${PORT}`);
}

export { handler };
