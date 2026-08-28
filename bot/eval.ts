/**
 * The evaluation: what a position is worth, without searching it.
 *
 * Units are hundredths of a pawn, the convention every chess engine uses, so the numbers
 * read the way people already expect — `+150` is a pawn and a half.
 *
 * Material and mobility are table stakes and would produce a bot that plays legal moves
 * and understands nothing. The term that makes it look like it has read the rules is
 * **bow potential** (RULES.md §4): three friendly pieces in a 120-degree elbow turn the
 * vertex into a ranged attacker, and a bot that cannot see a bow half-built will never
 * build one and will walk into every one you build. So bows are counted twice over — the
 * live ones, worth more when they are aimed at something, and the ones a single move away
 * from being live.
 *
 * Everything is measured in a single pass over the cells. The pass is the whole reason
 * the terms are shaped the way they are: king safety asks for an attacker *count* only
 * for a player down to their last king, because that is the only case where an attack is
 * lethal (§6.1), and with two kings alive the same attack is a risk a player may quite
 * reasonably be taking.
 */

import {
  attackersOf,
  type FastPosition,
  getBoard,
  hasBow,
  isKing,
  MAX_KINGS,
  OFF_BOARD,
  ownerOf,
  type PlayerIndex,
} from '@gok/engine';

export interface Weights {
  readonly pawn: number;
  readonly king: number;
  /** A spawn in hand: a pawn you have not spent a move placing yet. */
  readonly spawn: number;
  /** Per cell a piece can move to, counting glide destinations. */
  readonly mobility: number;
  /** Per live bow. */
  readonly bowLive: number;
  /** Extra, when a live bow's ray ends on an enemy piece. */
  readonly bowAimed: number;
  /** Per elbow that is one friendly piece short of being a bow. */
  readonly bowNear: number;
  /** Per attacker on the cell of a player's *last* king. */
  readonly kingAttacked: number;
  /** Per attacker on a king when its owner has a spare. */
  readonly kingAtRisk: number;
  /** Per cell that last king could step to. */
  readonly kingFlight: number;
  /** Per ring closer to the centre, per piece. */
  readonly centre: number;
}

/**
 * The default weights.
 *
 * A king is worth well over a pawn but nothing like a chess king: it is a fighting piece
 * that may capture anything (§3), it recruits a spawn when it does, and in the multi-king
 * formations losing one is survivable. Search handles the terminal case, so this number
 * only has to price the *piece*.
 */
export const DEFAULT_WEIGHTS: Weights = {
  pawn: 100,
  king: 420,
  spawn: 62,
  mobility: 3,
  bowLive: 22,
  bowAimed: 30,
  bowNear: 7,
  kingAttacked: -55,
  kingAtRisk: -14,
  kingFlight: 6,
  centre: 4,
};

/**
 * Distance from the centre, per cell, as a small bonus for being near it.
 *
 * Cached by cell count for the same reason boards are cached by radius: this is derived
 * purely from the geometry and never changes.
 */
const centreTables = new Map<number, Int32Array>();

function centreTable(radius: number, cells: number): Int32Array {
  const cached = centreTables.get(cells);
  if (cached) return cached;

  const board = getBoard(radius);
  const table = new Int32Array(cells);
  for (let i = 0; i < cells; i++) {
    const { q, r, s } = board.hexAt(i);
    const ring = (Math.abs(q) + Math.abs(r) + Math.abs(s)) / 2;
    table[i] = radius - ring;
  }
  centreTables.set(cells, table);
  return table;
}

/** Per-player subtotals, reused between calls so evaluating allocates nothing. */
const totals = new Int32Array(2);

/**
 * The position's value to the player to move, in centipawns.
 *
 * Negamax convention: a positive number means the side to move is better off. That makes
 * the search's sign handling a single negation and removes the whole class of bug where a
 * score is read from the wrong seat.
 */
export function evaluate(
  pos: FastPosition,
  weights: Weights = DEFAULT_WEIGHTS,
): number {
  const { board, cells } = pos;
  const centre = centreTable(board.radius, cells.length);

  totals[0] = 0;
  totals[1] = 0;

  for (let from = 0; from < cells.length; from++) {
    const piece = cells[from];
    if (piece === 0) continue;

    const me = ownerOf(piece);
    const king = isKing(piece);
    let score = king ? weights.king : weights.pawn;
    score += centre[from] * weights.centre;

    for (let dir = 0; dir < 6; dir++) {
      const to = board.neighborOf(from, dir);
      if (to === OFF_BOARD) continue;

      const target = cells[to];
      if (target === 0) {
        score += weights.mobility;
      } else if (ownerOf(target) !== me && (king || isKing(target))) {
        // A pawn may not take a pawn by stepping (§3); everything else may take
        // anything. The glide exemption is handled with the ray below.
        score += weights.mobility;
      }

      if (!hasBow(pos, from, dir, me)) {
        score += nearBow(pos, from, dir, me) * weights.bowNear;
        continue;
      }

      score += weights.bowLive;

      // Walk the shot. A glider crosses empty cells and stops on the first occupied one,
      // taking it if it belongs to the enemy — pawns included, the sole exemption from
      // the pawn-versus-pawn rule (§4).
      let ray = board.neighborOf(to, dir);
      while (ray !== OFF_BOARD) {
        const hit = cells[ray];
        if (hit === 0) {
          score += weights.mobility;
          ray = board.neighborOf(ray, dir);
          continue;
        }
        if (ownerOf(hit) !== me) {
          score += weights.mobility + weights.bowAimed;
        }
        break;
      }
    }

    totals[me] += score;
  }

  totals[0] += pos.spawns[0] * weights.spawn;
  totals[1] += pos.spawns[1] * weights.spawn;

  totals[0] += kingSafety(pos, 0, weights);
  totals[1] += kingSafety(pos, 1, weights);

  const me = pos.playerToMove;
  return totals[me] - totals[me ^ 1];
}

/**
 * Whether this elbow is one friendly piece short of a bow.
 *
 * The bow needs friendly pieces at `dir+2` and `dir+4` and an empty cell at `dir+3`
 * (§4). "One short" means the empty cell is already empty and exactly one flank is
 * friendly while the other is an empty cell on the board — so a single move completes it.
 * Returns `1` or `0` so the caller can multiply by a weight.
 */
function nearBow(
  pos: FastPosition,
  from: number,
  dir: number,
  player: PlayerIndex,
): number {
  const { board, cells } = pos;

  const behind = board.neighborOf(from, (dir + 3) % 6);
  if (behind === OFF_BOARD || cells[behind] !== 0) return 0;

  const a = board.neighborOf(from, (dir + 2) % 6);
  const b = board.neighborOf(from, (dir + 4) % 6);
  if (a === OFF_BOARD || b === OFF_BOARD) return 0;

  const friendlyA = cells[a] !== 0 && ownerOf(cells[a]) === player;
  const friendlyB = cells[b] !== 0 && ownerOf(cells[b]) === player;
  if (friendlyA === friendlyB) return 0;

  // The missing flank has to be a cell someone could actually move into.
  return (friendlyA ? cells[b] : cells[a]) === 0 ? 1 : 0;
}

/**
 * What this player's king position is worth to them.
 *
 * Two regimes, because the rules have two (§6.1). Down to a last king, an attacker is a
 * threat to end the game and flight squares are the answer to it. With a spare king, the
 * same attack costs a piece and no more, so it is priced like one.
 */
function kingSafety(
  pos: FastPosition,
  player: PlayerIndex,
  weights: Weights,
): number {
  const count = pos.kingCount[player];
  if (count === 0) return 0;

  const enemy = (player ^ 1) as PlayerIndex;
  const { board, cells } = pos;

  if (count > 1) {
    let score = 0;
    for (let i = 0; i < count; i++) {
      const cell = pos.kingCells[player * MAX_KINGS + i];
      score += attackersOf(pos, cell, enemy).length * weights.kingAtRisk;
    }
    return score;
  }

  const cell = pos.kingCells[player * MAX_KINGS];
  let score = attackersOf(pos, cell, enemy).length * weights.kingAttacked;

  // Flight squares, counted as cells the king could step to at all. Filtering those by
  // whether they are themselves attacked would be more accurate and would put six
  // attack scans inside every evaluation; the search is what discovers that the flight
  // was no good.
  for (let dir = 0; dir < 6; dir++) {
    const to = board.neighborOf(cell, dir);
    if (to === OFF_BOARD) continue;
    if (cells[to] === 0 || ownerOf(cells[to]) === enemy) score += weights.kingFlight;
  }

  return score;
}
