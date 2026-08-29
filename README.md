# Game of Kings

A hex-board strategy game of kings, pawns, and bows. Rewrite of
[gameofkings.io](https://gameofkings.io), which ran from 2020 and has been offline for a
while.

Two pieces, one board, and one unusual idea: three of your pieces at 120° form a **bow**
that launches the middle one as a glider, sliding until it hits something and capturing
anything it reaches — including pawns, which are otherwise immune to other pawns.

- **Rules** — [`engine/RULES.md`](engine/RULES.md)
- **Plan** — [`docs/rewrite-plan.html`](docs/rewrite-plan.html)
- **Previous implementations** — [`reference/`](reference/README.md)

## Status

Phase 4 of 6 complete. The rules engine is pinned by a perft suite generated from the 2023
build, the server persists everything and survives a restart mid-game, the client draws
the bow on the board and plays with a finger, and there is a tutorial that runs entirely
in the browser against the same engine. The bot is next.

| Phase |                                |          |
| ----- | ------------------------------ | -------- |
| 0     | Scaffold, toolchain, CI        | **done** |
| 1     | Engine core, pinned by perft   | **done** |
| 2     | Server, persistence, auth      | **done** |
| 3     | Client rebuild and design pass | **done** |
| 4     | Tutorial                       | **done** |
| 5     | Bot                            | next     |
| 6     | Ship                           |          |

The engine reproduces 108 golden perft cases — 16.5M nodes — from the 2023 implementation
exactly, between 62x and 618x faster, and adds move notation, threefold repetition and
working resignation, none of which existed before. The server stores a match as its move
log and derives everything else from it, so both clocks and the position come back exactly
after a restart. The client replays that same log through the same engine, so the two
cannot disagree about what is on the board — and so does the tutorial, which needs no
server at all and works with the network switched off.

## Getting started

Requires [Deno](https://deno.com) 2.9+ and Node 22+ (the client toolchain is npm-based;
everything else is Deno).

    cd client && npm install && cd ..

    deno task dev:server     # Deno API + WebSocket hub on :8787
    deno task dev:client     # Vite dev server on :5173, proxying to the above

Then open <http://localhost:5173>. The server creates `data/gok.db` on first run and
migrates it at every boot; set `GOK_DB` to put it elsewhere.

Four screens, two of which need no server at all:

    #/          the lobby
    #/learn     the tutorial
    #/play      a game against the bot, in this tab
    #/watch     two bots playing each other — unlinked, for looking at the engine

On any board, the arrow keys walk the move log: left and right by one move, up and down to
either end.

## Layout

    engine/     rules, geometry, movegen — zero dependencies, zero I/O
    tutorial/   the teaching script, and the interpreter that runs it
    bot/        evaluation and search (phase 5)
    shared/     wire schemas, reducers, clocks, and the protocol client
    server/     Deno: WebSocket hub, SQLite store, auth
    client/     Vite + React
    ops/        Caddy, systemd, Litestream
    reference/  frozen snapshots of the 2020 and 2023 builds — see reference/README.md

`engine/` deliberately imports nothing. That constraint is what lets the identical rules
run in the server, in the browser, in the bot's Web Worker and in the test harness — and
it is what makes the perft suite meaningful.

## Tasks

|                          |                                            |
| ------------------------ | ------------------------------------------ |
| `deno task test`         | Engine, shared and server tests            |
| `deno task smoke`        | End-to-end over real sockets               |
| `deno task check`        | Typecheck the Deno workspace               |
| `deno task ok`           | fmt + lint + typecheck + test (CI's gate)  |
| `deno task dev:server`   | API and WebSocket hub, watched             |
| `deno task dev:client`   | Vite dev server                            |
| `deno task build:client` | Production client build into `client/dist` |

## Deploying

See [`ops/README.md`](ops/README.md). One Deno process behind Caddy, SQLite on local disk,
Litestream streaming to object storage.
