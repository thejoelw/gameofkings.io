# ops/

Deployment for the existing Hetzner box, which already runs Caddy for scaffold.io.

## Layout on the server

    /srv/gameofkings/
      app/      # this repo, minus client/ sources
      client/   # contents of client/dist — what Caddy serves
      data/     # gok.db + WAL. The only writable path.

## First-time setup

1. `useradd --system --home /srv/gameofkings gameofkings`, then
   `mkdir -p /srv/gameofkings/{app,client,data}` and
   `chown -R gameofkings:gameofkings /srv/gameofkings`. The unit refuses to start if
   `data/` does not exist, because `ReadWritePaths` cannot grant access to a missing
   directory.
2. Copy `gameofkings.service` to `/etc/systemd/system/`, then
   `systemctl daemon-reload && systemctl enable --now gameofkings`
3. Append `Caddyfile` to the existing site config, then `caddy reload`.
4. Point the `gameofkings.io` A record at the box. Caddy provisions TLS on first hit — no
   manual certificates, which retires the old `updateDns.ts` and the hand-rolled HTTPS
   branch entirely.
5. Configure and start Litestream, then **run a restore into a scratch path** to prove the
   backup works.

## Deploy

    deno task build:client
    rsync -a --delete client/dist/ box:/srv/gameofkings/client/
    rsync -a --delete --exclude client --exclude reference ./ box:/srv/gameofkings/app/
    ssh box systemctl restart gameofkings

The server keeps no state in memory that isn't derived from the database, so a restart
mid-game is safe: live matches are replayed from their move logs, clocks are recomputed
from the move timestamps, and flag timers are rescheduled. Time keeps running across the
gap — a player who ran out while the process was down has still run out when it returns.

Schema migrations are forward-only and apply themselves at boot. A server started against
a database migrated by a _newer_ build refuses to run rather than guess, so a rollback
needs the database restored alongside the code.

    deno task smoke     # end-to-end over real sockets: handshake, a game, a restart

Worth running against a fresh deployment before pointing DNS at it.
