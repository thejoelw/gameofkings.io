# Game of Kings — rules specification

The authoritative statement of the rules. Until now they existed only as an implementation
(`common/moves.ts` in the 2023 build), which meant several important properties were
implicit in a nested loop and could be broken by an innocent-looking optimisation. This
document is what the engine is tested against.

Where this document and the code disagree, this document is wrong — but fix both.

---

## 1. The board

A hexagon of hexagons with radius `R`, giving `3R² + 3R + 1` cells. Supported radii are 2
through 6 (19 to 127 cells).

Cells use cube coordinates `(q, r, s)` with `q + r + s = 0`. Each cell has six neighbours,
indexed `0..5` in rotational order starting from NE:

| dir | name | Δ(q, r, s)  |
| --- | ---- | ----------- |
| 0   | NE   | (+1, −1, 0) |
| 1   | E    | (+1, 0, −1) |
| 2   | SE   | (0, +1, −1) |
| 3   | SW   | (−1, +1, 0) |
| 4   | W    | (−1, 0, +1) |
| 5   | NW   | (0, −1, +1) |

**The rotational ordering is load-bearing.** The bow rule (§4) is defined by offsets `+2`,
`+3` and `+4` around this cycle. Reordering the directions changes the game.

## 2. Pieces

Two types: **kings** and **pawns**. Each belongs to player 0 or player 1.

## 3. Stepping

Any piece may move to an adjacent cell, subject to §6.

Captures are permitted **with one exception: a pawn may not capture a pawn.** Everything
else may capture everything else — pawns capture kings, kings capture pawns, kings capture
kings.

**Recruitment.** When a _king_ captures any piece, its owner gains one spawn (§5). A pawn
capturing does not. This applies to any capture by a king, including a gliding one (§4).

## 4. The bow

The game's distinguishing mechanic.

Three friendly pieces in a 120° elbow can launch the piece at the elbow's vertex as a
**glider**. From the moving piece at cell `X`, for a direction `d`:

- the neighbours of `X` at `(d + 2) % 6` and `(d + 4) % 6` both hold **friendly** pieces;
- the neighbour of `X` at `(d + 3) % 6` — directly behind, opposite the launch — is
  **empty** and on the board;
- then the piece may glide from `X` in direction `d`, travelling over empty cells until it
  either leaves the board or reaches an occupied cell.

The glider may stop on any empty cell along the ray. If the ray reaches a cell holding an
**enemy** piece, it may capture it and stop there. It may not pass through or capture a
friendly piece.

**A glider may capture anything, including a pawn capturing a pawn** — this is the sole
exemption from §3.

Either piece type may be the glider, kings included; a gliding king that captures still
recruits (§3). The two flanking pieces are not moved or consumed, and a bow may be fired
repeatedly as long as the formation holds.

A _diamond_ — four pieces in a rhombus — is **not** a bow. Only the 120° elbow is.

### 4.1 The ray overlaps the ordinary step

The glide ray begins at the cell _adjacent_ to `X` in direction `d` — the same cell an
ordinary step (§3) would reach. So whenever a bow is active, the one-cell move in that
direction is reachable two ways.

They are the same move and must appear **once**. The 2023 generator emitted both, so its
raw move list contains duplicates whenever a bow is live. Nothing in that build depended
on the count — legality filtered each candidate independently and checkmate only tested
for emptiness — so the bug was invisible. It is very visible in perft, which counts.

**When generating golden counts from the 2023 engine as an oracle, deduplicate its output
first.** An undeduplicated oracle would bake this bug into the spec.

The overlap interacts with the pawn exemption in a way worth stating outright. A pawn
_stepping_ onto an adjacent enemy pawn is illegal; the same pawn _gliding_ onto that same
cell is legal, because a bow is live. Both produce the identical triple
`(movePiece, from, to)`, so deduplicating on that triple is lossless and the move needs no
extra field — legality is decided by the generator, not carried by the move.

The consequence is for the interface, not the engine: whether a given one-cell
pawn-takes-pawn is available depends on a bow the player has to notice. Phase 3 should
show _why_ that capture is legal rather than leaving it as an unexplained exception.

## 5. Spawning

Each player begins with `variant.spawnsAvailable` spawns (12 by default), plus one for
each capture made by one of their kings (§3).

A spawn places a **pawn** on an empty cell adjacent to one of the spawning player's own
**kings**, and decrements that player's spawn count. Spawning is a move; it ends the turn,
and it is subject to §6 like any other move.

## 6. Legality, check and checkmate

> **A move is illegal if and only if, after making it, the opponent has some reply after
> which the mover controls _zero_ kings.**

Read carefully: the condition is _zero kings_, not _any king lost_. In the multi-king
formations you are permitted to leave a king en prise, and losing one is a legal risk you
may choose to take. **Only your last king is protected.** This is intended.

**Checkmate** is having no legal move. Since passing (§7) is always available as a
pseudo-move, having no legal move means even passing loses your last king. The player who
delivered checkmate wins, and the game ends immediately.

### 6.1 The equivalent fast form

The definition above is quadratic if implemented literally — generate every reply to every
candidate move. It is equivalent to the following, which is what the engine actually does:

- Let `k` be the number of the mover's kings remaining **after** the candidate move.
- If `k ≥ 2` — the move is **legal**. A single reply captures at most one piece, so no
  reply can reach zero. _In diarchy, triarchy and colonies this means no legality
  filtering is needed at all while two or more of your kings stand: every pseudo-move is
  legal._
- If `k = 1` — the move is **illegal** exactly when some opponent pseudo-move can land on
  that king's cell. This is a reverse-attack query on a single square, not a full reply
  enumeration.
- If `k = 0` — the mover has already lost; every move is illegal, which is how checkmate
  reports itself.

The equivalence is asserted by the perft suite, not by this argument.

## 7. Passing

Passing is always a pseudo-move. It is legal unless it loses your last king (§6).

## 8. Ending the game

| Status        | Cause                                                            |
| ------------- | ---------------------------------------------------------------- |
| `checkmate`   | The player to move has no legal move (§6). Opponent wins.        |
| `resignation` | A player resigns. Opponent wins.                                 |
| `timeout`     | A player's clock reaches zero. Opponent wins.                    |
| `drawn`       | Both players pass in succession.                                 |
| `repetition`  | The same position occurs three times. Draw.                      |
| `aborted`     | Neither player made their opening move before the abort timeout. |

### 8.1 Threefold repetition

A position repeats when all of the following match a previous position in the same game:

- the placement of every piece, including type and owner;
- the player to move;
- **both players' remaining spawn counts.**

Spawn counts are part of the position because they are a real, exhaustible resource: the
same arrangement of pieces with 9 spawns in hand is not the same position as one with 2.
Omitting them would let a player claim a draw from a position that is materially
different.

Repetition is a property of the _game history_, not of a position, so it is tracked by the
match rather than by movegen — and it therefore has no effect on perft.

The third occurrence draws automatically; there is no claim step.

## 9. Formations

The starting arrangement, by name. `R` is the board radius.

| Formation  | Min radius | Kings per player | Placement                                     |
| ---------- | ---------- | ---------------- | --------------------------------------------- |
| `monarchy` | 2          | 1                | One king each, facing across the centre.      |
| `diarchy`  | 3          | 2                | Two adjacent kings each.                      |
| `triarchy` | 3          | 3                | Three kings each in a triangle.               |
| `colonies` | 3          | 3                | Kings alternate around the six board corners. |

Exact cell coordinates are in `formations.ts`, keyed by `"q,r,s"` string so they are
independent of the board's internal cell ordering.

## 10. Ratings

Glicko-2, updated when a match ends in `checkmate`, `timeout`, `resignation`, `drawn` or
`repetition`. Aborted matches do not affect ratings.

`variant.stakes` multiplies the rating swing by feeding the same result into Glicko that
many times. `stakes: 0` means unrated. This is a deviation from Glicko as specified —
carried forward from the 2023 build deliberately, and flagged here so it is a decision
rather than an accident.

## 11. Notation

Games are written down using the scheme in `notation.ts`: files are letters taken from
`q`, ranks count up each file from its bottom cell, and the centre of a radius-5 board is
`f6` — the convention hexagonal chess uses.

    f6-g6    a step
    f6xg6    a capture
    f6xi3    a capture ending a glide; the distance is what says a bow fired (§4)
    f6*g6    a spawn: the king on f6 places a pawn on g6
    pass
    resign

with `+` for check and `#` for checkmate. Spawns name their king because two kings
adjacent to the same empty cell generate two distinct moves; they reach identical
positions, but the log records which king acted.

Neither previous build could express a game as text at all — moves existed only as pairs
of indices into one particular board ordering.
