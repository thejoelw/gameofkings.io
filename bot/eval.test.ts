/**
 * An evaluation cannot be tested against a right answer — there isn't one. What it can be
 * tested against is its own symmetries, and those are strict: the board has none of a
 * chessboard's asymmetries (no pawn direction, no castling, no back rank), so a position
 * and the same position with the colours swapped and the board turned round *are* the same
 * position, and must be worth the same.
 *
 * That property catches the whole family of bugs where a term is computed for one player
 * and quietly added to the other's total, which is otherwise almost invisible: the bot
 * plays plausible moves and is simply worse than it should be as one of the two seats.
 */

import { assertAlmostEquals, assertEquals } from '@std/assert';

import {
  codeFromPiece,
  decodePiece,
  type FastPosition,
  FORMATION_NAMES,
  formationInfo,
  type FormationName,
  fromPosition,
  generateLegalMoves,
  getBoard,
  initialPosition,
  makeMove,
  makePosition,
  MoveList,
  type PieceCode,
  type PlayerIndex,
  type Variant,
} from '@gok/engine';

import { evaluate } from './eval.ts';

const variantOf = (formation: FormationName, radius?: number): Variant => ({
  radius: radius ?? Math.max(formationInfo(formation).minRadius, 4),
  formation,
  spawnsAvailable: 8,
  timeInitialMs: 600_000,
  timeIncrementMs: 5_000,
  stakes: 0,
});

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

const swapOwner = (code: PieceCode): PieceCode =>
  (code[0] + (code[1] === '0' ? '1' : '0')) as PieceCode;

/**
 * The same position seen from the other seat: every piece changes hands, the board turns
 * 180 degrees about its centre, the spawn counts swap, and so does the side to move.
 *
 * The rotation is `(q, r, s) -> (-q, -r, -s)`, which a hex board of any radius is closed
 * under. It maps direction `d` to `d + 3`, and every rule that reads a direction reads it
 * as an offset from another (§4's `+2 / +3 / +4`), so the rules are unchanged by it.
 */
function turnAround(pos: FastPosition): FastPosition {
  const board = getBoard(pos.variant.radius);
  const pieces: Record<string, PieceCode> = {};

  for (let i = 0; i < pos.cells.length; i++) {
    const encoded = pos.cells[i];
    if (encoded === 0) continue;
    const { q, r } = board.hexAt(i);
    const to = board.indexAt(-q, -r);
    pieces[board.keyAt(to)] = swapOwner(codeFromPiece(decodePiece(encoded)!));
  }

  return fromPosition(makePosition({
    variant: pos.variant,
    playerToMove: (pos.playerToMove ^ 1) as PlayerIndex,
    spawnsAvailable: [pos.spawns[1], pos.spawns[0]],
    pieces,
  }));
}

Deno.test('a position is worth the same from either seat', () => {
  // Run over random play rather than a handful of set positions: the asymmetry to fear is
  // one that only shows up when a bow points a particular way, and no hand-built case
  // reliably contains one.
  for (const formation of FORMATION_NAMES) {
    const variant = variantOf(formation);
    const pos = initialPosition(variant);
    const random = rng(31337);
    const list = new MoveList();

    for (let ply = 0; ply < 160; ply++) {
      assertEquals(
        evaluate(pos),
        evaluate(turnAround(pos)),
        `${formation}: the two seats disagree at ply ${ply}`,
      );

      generateLegalMoves(pos, list);
      if (list.length === 0) break;
      makeMove(pos, list.at(Math.floor(random() * list.length)));
    }
  }
});

Deno.test('the score negates when only the side to move changes', () => {
  // Negamax rests on this: the search negates a child's score rather than tracking whose
  // turn it was. An evaluation with a tempo term would break the assumption, so the
  // assumption is written down here rather than left in the search's comments.
  const variant = variantOf('monarchy');
  const pos = initialPosition(variant);
  const random = rng(555);
  const list = new MoveList();

  for (let ply = 0; ply < 40; ply++) {
    const mine = evaluate(pos);
    pos.playerToMove = (pos.playerToMove ^ 1) as PlayerIndex;
    const theirs = evaluate(pos);
    pos.playerToMove = (pos.playerToMove ^ 1) as PlayerIndex;
    assertEquals(mine, -theirs, `ply ${ply}`);

    generateLegalMoves(pos, list);
    if (list.length === 0) break;
    makeMove(pos, list.at(Math.floor(random() * list.length)));
  }
});

Deno.test('the opening position is level', () => {
  // Every formation is built symmetrically, so anything but zero means a term is reading
  // the board rather than the position.
  for (const formation of FORMATION_NAMES) {
    assertEquals(evaluate(initialPosition(variantOf(formation))), 0, formation);
  }
});

const build = (
  pieces: Record<string, PieceCode>,
  spawns: readonly [number, number] = [0, 0],
  radius = 4,
) =>
  fromPosition(makePosition({
    variant: variantOf('monarchy', radius),
    playerToMove: 0,
    spawnsAvailable: [spawns[0], spawns[1]],
    pieces,
  }));

Deno.test('a pawn up is better than level, and a king up is better still', () => {
  // The two kings sit on cells that are each other's reflection through the centre, so
  // the position really is level — a centralisation term prices `0,0,0` and `3,0,-3` very
  // differently and would make a lopsided pair look like an advantage.
  const level = build({ '-2,0,2': 'k0', '2,0,-2': 'k1' });
  const pawnUp = build({ '-2,0,2': 'k0', '2,0,-2': 'k1', '-1,0,1': 'p0' });
  const kingUp = build({ '-2,0,2': 'k0', '2,0,-2': 'k1', '-1,0,1': 'k0' });

  assertEquals(evaluate(level), 0);
  assertEquals(evaluate(pawnUp) > 0, true);
  assertEquals(evaluate(kingUp) > evaluate(pawnUp), true, 'a king outweighs a pawn');
});

Deno.test('a spawn in hand is worth something, and less than a pawn on the board', () => {
  const inHand = build({ '-2,0,2': 'k0', '2,0,-2': 'k1' }, [1, 0]);
  const onBoard = build({ '-2,0,2': 'k0', '2,0,-2': 'k1', '-1,0,1': 'p0' }, [0, 0]);

  assertEquals(evaluate(inHand) > 0, true, 'a pawn you have not placed still counts');
  assertEquals(
    evaluate(inHand) < evaluate(onBoard),
    true,
    'but a pawn on the board is worth more than the promise of one',
  );
});

Deno.test('a live bow is worth more than the same pieces standing apart', () => {
  // The bow is the game's one mechanic that has no equivalent anywhere else (§4), and an
  // evaluation blind to it plays three pawns as three pawns instead of as a weapon.
  const bow = build({
    '0,0,0': 'p0', // the vertex, firing east
    '-1,1,0': 'p0', // flank, SW
    '0,-1,1': 'p0', // flank, NW
    // '-1,0,1' — behind the vertex, and must stay empty
    '-4,0,4': 'k0',
    '4,0,-4': 'k1',
  });
  const scattered = build({
    '0,0,0': 'p0',
    '-1,1,0': 'p0',
    '0,-3,3': 'p0', // the same three pawns, one of them out of the elbow
    '-4,0,4': 'k0',
    '4,0,-4': 'k1',
  });

  assertEquals(
    evaluate(bow) > evaluate(scattered),
    true,
    'three pawns in an elbow beat three pawns in a heap',
  );
});

Deno.test('a bow aimed at a piece is worth more than one aimed at nothing', () => {
  const base: Record<string, PieceCode> = {
    '0,0,0': 'p0',
    '-1,1,0': 'p0',
    '0,-1,1': 'p0',
    '-4,0,4': 'k0',
    '4,-4,0': 'k1',
  };
  const empty = build(base);
  const aimed = build({ ...base, '3,0,-3': 'p1' });

  // The target is worth something to its owner too, so compare the difference the bow
  // makes rather than the totals.
  const bare = build({ ...base, '3,-3,0': 'p1' }); // a pawn the bow does not point at
  assertEquals(
    evaluate(aimed) > evaluate(bare),
    true,
    'the same enemy pawn is worth more to attack than to ignore',
  );
  assertEquals(
    evaluate(empty) > evaluate(aimed),
    true,
    'and an enemy pawn is still a pawn',
  );
});

Deno.test('a last king under attack is worth less than a safe one', () => {
  const safe = build({ '0,0,0': 'k0', '4,0,-4': 'k1', '4,-1,-3': 'p1' });
  const attacked = build({ '0,0,0': 'k0', '4,0,-4': 'k1', '1,0,-1': 'p1' });

  assertEquals(
    evaluate(attacked) < evaluate(safe),
    true,
    'an attacker on the only king has to cost something',
  );
});

Deno.test('evaluation is a pure function of the position', () => {
  // It reuses a module-level scratch buffer for the per-player subtotals, which is the
  // sort of thing that works until two evaluations interleave.
  const a = build({ '-2,0,2': 'k0', '2,0,-2': 'k1', '-1,0,1': 'p0' });
  const b = build({ '-2,0,2': 'k0', '2,0,-2': 'k1', '1,0,-1': 'p1' });

  const first = evaluate(a);
  evaluate(b);
  assertAlmostEquals(evaluate(a), first, 0);
});
