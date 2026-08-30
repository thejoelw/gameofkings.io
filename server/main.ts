/**
 * Game of Kings server.
 *
 * One process: a WebSocket hub, a SQLite file, and the clocks. Static assets are served
 * by Caddy in production (see `ops/`), so this only ever answers `/api/*` and `/ws`.
 *
 * The 2023 build restarted itself every 4.7 days, because nothing it held was written
 * down and a leak would eventually take it out anyway. Both reasons are gone: state is
 * derived from the database at boot, and rooms are evicted when nothing is watching.
 */

import { PROTOCOL_VERSION } from '@gok/shared';
import { getBoard } from '@gok/engine';

import { GameServer } from './app.ts';
import { Connection } from './connection.ts';
import { openDatabase } from './db.ts';
import { makeDispatcher } from './dispatch.ts';
import { originAllowed, parseOrigins } from './origins.ts';
import { Store } from './store.ts';

const PORT = Number(Deno.env.get('GOK_PORT') ?? 8787);
const HOST = Deno.env.get('GOK_HOST') ?? '127.0.0.1';
const DB_PATH = Deno.env.get('GOK_DB') ?? 'data/gok.db';
/**
 * Comma-separated origins allowed to open a socket, or unset for any.
 *
 * Unset is right when one host serves the client and the server, because a page can
 * always reach its own origin. Set it when they are split — see `origins.ts` for what the
 * list is and is not worth.
 */
const ORIGINS = parseOrigins(Deno.env.get('GOK_ORIGINS'));

/** How often to drop rooms nobody is watching. */
const SWEEP_INTERVAL_MS = 60_000;

export interface RunningServer {
  readonly app: GameServer;
  readonly store: Store;
  shutdown(): Promise<void>;
}

export function start(
  dbPath = DB_PATH,
  port = PORT,
  hostname = HOST,
  origins: readonly string[] = ORIGINS,
): RunningServer {
  const store = new Store(openDatabase({ path: dbPath, verbose: true }));
  const app = new GameServer({ store });
  const dispatcher = makeDispatcher(app, store);

  const restored = app.restore();
  console.log(
    `restored ${restored.matches} live match(es)` +
      (restored.expired > 0
        ? `, ${restored.expired} of which had already run out of time`
        : ''),
  );

  const startedAt = Date.now();
  const sweeper = setInterval(() => app.sweep(), SWEEP_INTERVAL_MS);

  const handler = (req: Request): Response => {
    const url = new URL(req.url);

    if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      const origin = req.headers.get('origin');
      if (!originAllowed(origin, origins)) {
        console.warn(`refused a socket from origin ${origin}`);
        return new Response('Forbidden origin', { status: 403 });
      }
      return upgrade(req);
    }

    if (url.pathname === '/api/health') {
      return Response.json({
        ok: true,
        protocol: PROTOCOL_VERSION,
        uptimeMs: Date.now() - startedAt,
        rooms: app.hub.size,
        // Touching the engine here makes a broken workspace import fail at boot rather
        // than on the first move of a real game.
        boards: [2, 3, 4, 5, 6].map((r) => ({ radius: r, cells: getBoard(r).size })),
      });
    }

    return new Response('Not found', { status: 404 });
  };

  function upgrade(req: Request): Response {
    const { socket, response } = Deno.upgradeWebSocket(req);
    const conn = new Connection((data) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(data);
    });

    socket.addEventListener('open', () => {
      // The server speaks first. Everything the client says afterwards is signed
      // against this nonce, which is why a recorded handshake cannot be replayed.
      conn.send({
        t: 'challenge',
        nonce: conn.challenge.nonce,
        protocol: PROTOCOL_VERSION,
        serverTime: Date.now(),
      });
    });

    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') {
        conn.fail('protocol', 'text frames only');
        return;
      }
      // Queued rather than awaited: packets must be handled in the order they arrived.
      conn.enqueue(() => dispatcher.handle(conn, event.data));
    });

    socket.addEventListener('close', () => dispatcher.close(conn));
    socket.addEventListener('error', () => dispatcher.close(conn));

    return response;
  }

  const server = Deno.serve({ port, hostname }, handler);
  console.log(
    `game-of-kings server listening on http://${hostname}:${port} (db: ${dbPath})` +
      (origins.length > 0 ? `, origins: ${origins.join(' ')}` : ', any origin'),
  );

  return {
    app,
    store,
    async shutdown() {
      clearInterval(sweeper);
      app.close();
      await server.shutdown();
      store.close();
    },
  };
}

if (import.meta.main) {
  const running = start();

  // Close the database cleanly so WAL is checkpointed and Litestream sees a tidy file.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    Deno.addSignalListener(signal, () => {
      console.log(`\n${signal}: shutting down`);
      running.shutdown().then(() => Deno.exit(0));
    });
  }
}
