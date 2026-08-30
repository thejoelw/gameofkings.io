# ops/

Deployment for the existing Hetzner box, which already runs Caddy for scaffold.io.

The two halves are hosted separately: the client on Cloudflare Pages, the server here.
That split is the whole reason `VITE_GOK_SERVER` and `GOK_ORIGINS` exist, and it is the
thing most likely to be misconfigured — see "The split" below before deploying either.

## Layout on the server

    /srv/gameofkings/
      app/      # this repo, minus client/ sources
      data/     # gok.db + WAL. The only writable path.

`client/` is gone from the box: Pages serves it. Uncomment the single-origin block in
`Caddyfile` to put it back.

## First-time setup

1. `useradd --system --home /srv/gameofkings gameofkings`, then
   `mkdir -p /srv/gameofkings/{app,client,data}` and
   `chown -R gameofkings:gameofkings /srv/gameofkings`. The unit refuses to start if
   `data/` does not exist, because `ReadWritePaths` cannot grant access to a missing
   directory.
2. Copy `gameofkings.service` to `/etc/systemd/system/`, then
   `systemctl daemon-reload && systemctl enable --now gameofkings`
3. Append `Caddyfile` to the existing site config, then `caddy reload`.
4. Point the `api.gameofkings.io` A record at the box, and `gameofkings.io` at Pages.
   Caddy provisions TLS on first hit — no manual certificates, which retires the old
   `updateDns.ts` and the hand-rolled HTTPS branch entirely.
5. Configure and start Litestream, then **run a restore into a scratch path** to prove the
   backup works.

## The split

Two settings have to agree, and nothing fails loudly when they do not — a mismatch shows
up as a client that says "Reconnecting" forever.

| Where                 | Setting                                      |
| --------------------- | -------------------------------------------- |
| Cloudflare Pages      | `VITE_GOK_SERVER=https://api.gameofkings.io` |
| `gameofkings.service` | `GOK_ORIGINS=https://gameofkings.io,...`     |

`GOK_ORIGINS` has to list every hostname the client is served from. Pages gives every
deployment a `*.pages.dev` address, so a preview build talking to production needs its
origin in the list too — or, better, does not talk to production at all.

The Pages build:

    Build command:     cd client && npm ci && npm run build
    Output directory:  client/dist
    Root directory:    the repository root, not client/
    NODE_VERSION:      22

The root directory matters. The client compiles `engine/`, `shared/`, `tutorial/` and
`bot/` from source rather than consuming a build, so a build rooted at `client/` cannot
see the files it needs.

## Deploy

The server only. Pages deploys itself on push.

    rsync -a --delete --exclude client --exclude reference ./ box:/srv/gameofkings/app/
    ssh box systemctl restart gameofkings

Deno caches modules on first run, and `ProtectSystem=strict` leaves nothing writable but
`data/`. Warm the cache as part of the deploy, or the first boot on a new box fails:

    ssh box "cd /srv/gameofkings/app && DENO_DIR=/srv/gameofkings/cache deno cache server/main.ts"

The server keeps no state in memory that isn't derived from the database, so a restart
mid-game is safe: live matches are replayed from their move logs, clocks are recomputed
from the move timestamps, and flag timers are rescheduled. Time keeps running across the
gap — a player who ran out while the process was down has still run out when it returns.

Schema migrations are forward-only and apply themselves at boot. A server started against
a database migrated by a _newer_ build refuses to run rather than guess, so a rollback
needs the database restored alongside the code.

    deno task smoke     # end-to-end over real sockets: handshake, a game, a restart

Worth running against a fresh deployment before pointing DNS at it.
