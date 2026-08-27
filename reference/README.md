# reference/

Frozen snapshots of the two previous implementations. **Nothing here is built, tested,
linted or imported by the running application** — `deno.json` excludes the whole
directory from `fmt`, `lint` and `check`.

They are here for one reason: the rules of Game of Kings were never written down, so
these codebases are the only surviving specification of them. Phase 1 uses
`deno-2023/common/moves.ts` as a live oracle to generate the perft golden files that the
new engine is validated against. If this snapshot drifts or disappears, that validation
becomes unreproducible.

`engine/RULES.md` is the prose specification extracted from these. Once the perft goldens
are committed, that document plus the goldens supersede this directory — but keep it
anyway; it costs 560 KB and it is the only record of how the thing actually behaved.

## `deno-2023/`

The Deno rewrite, last commit 2023-08-01 (plus uncommitted work). Raw WebSockets,
keypair identity, React 18 + Semantic UI, and no persistence at all.

The parts that matter:

| Path                     | Why it matters                                                     |
| ------------------------ | ------------------------------------------------------------------ |
| `common/moves.ts`        | **The oracle.** Move generation, legality, checkmate.               |
| `common/board.ts`        | Topology via honeycomb-grid — the geometry `engine/hex.ts` reproduces. |
| `common/cells.ts`        | Starting formations, keyed by `"q,r,s"`.                            |
| `common/modules.ts`      | The reducer/broadcast pattern the new sync layer keeps.             |
| `client/Board.tsx`       | Board rendering and drag interaction.                               |
| `client/RulesModal.tsx`  | The clearest existing statement of the rules, with diagrams.        |
| `server/dispatch.ts`     | Match lifecycle, clocks, abort/timeout handling.                    |

Note that `common/moves.ts` emits **duplicate moves** whenever a bow is live — the glide
ray starts on the cell an ordinary step also reaches. Deduplicate on
`(type, fromIndex, toIndex)` before using it as an oracle. See `engine/RULES.md` §4.1.

## `node-2020/`

The original. Socket.io, Postgres, CRA. Superseded, but it has two things the 2023
version lost:

| Path                              | Why it matters                                              |
| --------------------------------- | ------------------------------------------------------------ |
| `tutorial-client/src/tutorial.ts` | The tutorial script. Good writing; Phase 4 ports the content. |
| `server/migrations/`              | The original schema, as a sanity check on the new one.        |
