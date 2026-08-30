# Working in this repo

Rewrite of gameofkings.io. Read `engine/RULES.md` before touching anything that decides
what a legal move is, and `docs/rewrite-plan.html` for where the work is going.

## Working practice

- **Do not commit except if the user asks.** Leave finished work in the working tree and
  say what changed.

## Hard constraints

- **`engine/` imports nothing.** No dependencies, no I/O, no React, no `Deno.*`, no
  `window`. The same rules run in the server, the browser, the bot worker and the tests; a
  single import breaks three of the four. Wire schemas go in `shared/`.
- **`reference/` is frozen.** Read it, never edit it, never import it from application
  code. It is the oracle for the perft goldens.
- **`engine/RULES.md` is the specification.** If behaviour and the document disagree, fix
  both — do not silently follow the code.
- Cells are addressed by `"q,r,s"` **coordinate key** in anything durable: formations,
  tutorial scripts, golden files, tests. Cell _indices_ are an internal detail of a
  particular board ordering and must not leak into stored data.
- The `DIRECTIONS` array's rotational order is load-bearing — the bow rule is defined by
  `+2 / +3 / +4` offsets around it. Reordering it changes the game.
- **A match is its move log.** The position, both clocks and the result are derived from
  it, never stored alongside it. That is what makes a restart mid-game invisible, and it
  means a second copy of any of them is a bug, not an optimisation.
- **Migrations are forward-only.** Never edit one that has shipped; add another. There are
  no down-migrations on purpose — see the note in `server/migrations.ts`.
- **The actor comes from the connection.** No inbound message has a field naming a user,
  and `shared/protocol.ts` uses strict objects so supplying one is a parse error. Every
  operation on `GameServer` takes the actor as its first argument.
- **The tutorial is data, run locally.** `tutorial/` is a workspace member rather than
  part of `client/` so its script is covered by tests: every task must be satisfiable by a
  move the engine actually offers. A tutorial that has quietly broken is worse than none,
  which is what the 2023 build shipped.

## Commands

    deno task ok             # fmt + lint + typecheck + test — run before saying done
    deno task test
    deno task smoke          # end-to-end over real sockets; needs to bind a port
    cd client && npm run build

The client is npm-based; everything else is a Deno workspace. Both are checked in CI.

## Conventions

- `deno fmt` settings live in the root `deno.json`: single quotes, 90 columns. Don't
  hand-format; run the formatter.
- Prefer coordinate keys and named constants over magic indices in tests — a failing
  assertion should say `"1,-2,1"`, not `cell 7`.
- Tests state the property they protect, and comments say _why_, especially where the code
  is guarding a specific bug from the old build.

## Things that were wrong in the old build

Recorded so they don't get reintroduced. The full ledger is in the plan document.

- Board topology was cached in a `WeakMap` keyed on the _variant object_, so deserialised
  variants never hit the cache; the builder was quadratic besides. Fixed in
  `engine/board.ts` — keep it keyed by radius.
- Move generation ran three times per React render. Memoize it.
- Legality was checked by enumerating every opponent reply to every candidate move. See
  RULES.md §6.1 for the equivalent cheap form; with two or more kings alive there is
  nothing to check at all.
- The generator emitted duplicate moves whenever a bow was live (RULES.md §4.1).
- Identity was a self-signed public key with no server nonce, so the handshake was
  replayable. Dispatchers also read the actor out of client payloads. Both must stay
  fixed: **the actor always comes from the connection.**
- The client reconnected its socket but never re-subscribed, so boards silently froze.
- The board only handled mouse events, making the game unplayable on touch devices.
