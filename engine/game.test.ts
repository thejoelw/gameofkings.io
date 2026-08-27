import { assertEquals, assertThrows } from '@std/assert';

import { getBoard } from './board.ts';
import { Game, positionKey, REPETITION_LIMIT } from './game.ts';
import { cellIndex, cellName, formatGame, formatMove, parseMove } from './notation.ts';
import { fromPosition, initialPosition } from './position.ts';
import { makePosition } from './setup.ts';
import { positionByName } from './testing/positions.ts';
import type { FormationName, Move, Variant } from './types.ts';
import { FORMATION_NAMES } from './types.ts';
import { formationInfo } from './formations.ts';

const variantOf = (formation: FormationName, radius: number): Variant => ({
  radius,
  formation,
  spawnsAvailable: 12,
  timeInitialMs: 900_000,
  timeIncrementMs: 15_000,
  stakes: 1,
});

// --- notation -------------------------------------------------------------

Deno.test('cell names round-trip on every board', () => {
  for (let radius = 2; radius <= 6; radius++) {
    const board = getBoard(radius);
    const seen = new Set<string>();

    for (let i = 0; i < board.size; i++) {
      const name = cellName(board, i);
      assertEquals(seen.has(name), false, `radius ${radius}: duplicate name ${name}`);
      seen.add(name);
      assertEquals(
        cellIndex(board, name),
        i,
        `radius ${radius}: ${name} did not round-trip`,
      );
    }
  }
});

Deno.test('the centre of a radius-5 board is f6', () => {
  // Matches hexagonal chess convention, which is where the scheme comes from.
  const board = getBoard(5);
  assertEquals(cellName(board, board.indexOf('0,0,0')!), 'f6');
  assertEquals(cellIndex(board, 'f6'), board.indexOf('0,0,0'));
});

Deno.test('rank 1 is the bottom of each file', () => {
  const board = getBoard(4);
  for (let i = 0; i < board.size; i++) {
    const name = cellName(board, i);
    if (!name.endsWith('1')) continue;
    // Direction 2 (SE) is the only neighbour that stays in the same file, so it is the
    // one that must be off the board. The bottom rim zigzags, so a rank-1 cell can
    // perfectly well have a rank-1 neighbour to its SW.
    assertEquals(board.neighborOf(i, 2), -1, `${name} has a cell below it in its file`);
  }
});

Deno.test('unknown cell names are rejected rather than guessed at', () => {
  const board = getBoard(2);
  assertEquals(cellIndex(board, 'z9'), undefined);
  assertEquals(cellIndex(board, 'a99'), undefined);
  assertEquals(cellIndex(board, 'nonsense'), undefined);
  // File 'a' on a radius-2 board holds only three cells, so a4 runs off the top of it.
  assertEquals(cellIndex(board, 'a1') !== undefined, true, 'a1 is a real cell');
  assertEquals(cellIndex(board, 'a4'), undefined, 'a4 is past the end of file a');
});

Deno.test('moves format with the right separator and suffix', () => {
  const { setup } = positionByName('bow-fires');
  const pos = fromPosition(makePosition(setup));
  const board = pos.board;

  const step: Move = {
    type: 'movePiece',
    fromIndex: board.indexOf('0,0,0')!,
    toIndex: board.indexOf('1,-1,0')!,
  };
  assertEquals(formatMove(pos, step).includes('-'), true, 'a step uses a dash');

  const glideCapture: Move = {
    type: 'movePiece',
    fromIndex: board.indexOf('0,0,0')!,
    toIndex: board.indexOf('4,0,-4')!,
  };
  assertEquals(formatMove(pos, glideCapture).includes('x'), true, 'a capture uses an x');

  assertEquals(formatMove(pos, { type: 'pass' }), 'pass');
  assertEquals(formatMove(pos, { type: 'resign' }), 'resign');
});

Deno.test('a spawn is written with its king and a star', () => {
  const pos = initialPosition(variantOf('monarchy', 4));
  const spawn = pos.board.indexOf('1,-2,1')!;
  const empty = pos.board.indexOf('1,-1,0')!;
  const text = formatMove(pos, { type: 'spawnPiece', fromIndex: spawn, toIndex: empty });
  assertEquals(text.includes('*'), true, text);
});

Deno.test('checkmate is marked with a hash', () => {
  // The known mate position with its key attacker pulled one cell back, so that
  // player 1 can play into mate and the delivering move can be rendered.
  const { setup } = positionByName('checkmate');
  const preMate = makePosition({
    ...setup,
    playerToMove: 1,
    pieces: {
      '0,0,0': 'k0',
      '0,1,-1': 'p0',
      '-2,0,2': 'p1', // one step west of where it delivers mate
      '-2,1,1': 'p1',
      '2,-1,-1': 'k1',
    },
  });

  const pos = fromPosition(preMate);
  const board = pos.board;
  const mating: Move = {
    type: 'movePiece',
    fromIndex: board.indexOf('-2,0,2')!,
    toIndex: board.indexOf('-1,0,1')!,
  };

  const text = formatMove(pos, mating);
  assertEquals(text.endsWith('#'), true, `expected a mate suffix, got ${text}`);

  // And the game agrees once it is actually played.
  const game = new Game(setup.variant, pos);
  game.play(mating);
  assertEquals(game.status, 'checkmate');
  assertEquals(game.winner, 1);
});

Deno.test('every legal move round-trips through parse', () => {
  for (const formation of FORMATION_NAMES) {
    const variant = variantOf(formation, Math.max(formationInfo(formation).minRadius, 4));
    const pos = initialPosition(variant);

    for (const move of new Game(variant).legalMoves()) {
      const text = formatMove(pos, move);
      assertEquals(
        parseMove(pos, text),
        move,
        `${formation}: ${text} did not round-trip`,
      );
    }
  }
});

Deno.test('parse rejects illegal and malformed moves', () => {
  const pos = initialPosition(variantOf('monarchy', 4));
  assertEquals(parseMove(pos, 'a1-a2'), undefined, 'off-board');
  assertEquals(parseMove(pos, 'garbage'), undefined);

  // Well-formed and on the board, but moves the opponent's king. Derived from the
  // board rather than hardcoded: file letters depend on the radius.
  const board = pos.board;
  const theirKing = cellName(board, board.indexOf('-1,2,-1')!);
  const beside = cellName(board, board.indexOf('0,2,-2')!);
  assertEquals(parseMove(pos, `${theirKing}-${beside}`), undefined);
});

Deno.test('a game renders as numbered turns', () => {
  const variant = variantOf('monarchy', 4);
  const game = new Game(variant);
  const moves: Move[] = [];
  for (let i = 0; i < 4; i++) {
    // Skip passes: two in succession would draw the game (§8).
    const m = game.legalMoves().find((x) => x.type !== 'pass')!;
    game.play(m);
    moves.push(m);
  }
  const text = formatGame(initialPosition(variant), moves);
  assertEquals(text.startsWith('1.'), true, text);
  assertEquals(text.includes('2.'), true, text);
});

// --- repetition and game end ----------------------------------------------

Deno.test('position key includes spawn counts', () => {
  // §8.1: the same arrangement with different spawns in hand is a different position.
  const variant = variantOf('monarchy', 4);
  const a = initialPosition(variant);
  const b = initialPosition({ ...variant, spawnsAvailable: 11 });
  assertEquals(
    positionKey(a) === positionKey(b),
    false,
    'spawns must be part of the key',
  );
});

Deno.test('position key distinguishes side to move', () => {
  const variant = variantOf('monarchy', 4);
  const a = initialPosition(variant);
  const b = initialPosition(variant);
  b.playerToMove = 1;
  assertEquals(positionKey(a) === positionKey(b), false);
});

Deno.test('threefold repetition draws the game', () => {
  const variant = variantOf('diarchy', 4);
  const game = new Game(variant);
  const board = game.position.board;

  // Shuffle two kings back and forth. Diarchy keeps two kings alive throughout, so
  // nothing gets filtered and the cycle is guaranteed legal.
  const at = (k: string) => board.indexOf(k)!;
  const cycle: Move[] = [
    { type: 'movePiece', fromIndex: at('1,-3,2'), toIndex: at('1,-2,1') },
    { type: 'movePiece', fromIndex: at('-1,3,-2'), toIndex: at('-1,2,-1') },
    { type: 'movePiece', fromIndex: at('1,-2,1'), toIndex: at('1,-3,2') },
    { type: 'movePiece', fromIndex: at('-1,2,-1'), toIndex: at('-1,3,-2') },
  ];

  // The starting position already counts as the first occurrence, so two full cycles
  // bring it to three.
  for (let round = 0; round < 2; round++) {
    for (const move of cycle) {
      assertEquals(game.isOver, false, `game ended early in round ${round}`);
      game.play(move);
    }
  }

  assertEquals(game.repetitionCount(), REPETITION_LIMIT);
  assertEquals(game.status, 'repetition');
  assertEquals(game.winner, undefined, 'repetition is a draw, not a win');
  assertEquals(game.legalMoves().length, 0, 'a finished game offers no moves');
});

Deno.test('two passes in succession draw the game', () => {
  const game = new Game(variantOf('monarchy', 4));
  game.play({ type: 'pass' });
  assertEquals(game.status, 'playing', 'one pass is not a draw');
  game.play({ type: 'pass' });
  assertEquals(game.status, 'drawn');
});

Deno.test('resignation ends the game and awards the opponent', () => {
  const game = new Game(variantOf('monarchy', 4));
  assertEquals(game.position.playerToMove, 0);
  game.play({ type: 'resign' });
  assertEquals(game.status, 'resignation');
  assertEquals(game.winner, 1);
});

Deno.test('a finished game refuses further moves', () => {
  const game = new Game(variantOf('monarchy', 4));
  game.play({ type: 'resign' });
  assertThrows(() => game.play({ type: 'pass' }), Error, 'resignation');
});

Deno.test('illegal moves are refused', () => {
  const game = new Game(variantOf('monarchy', 4));
  const board = game.position.board;
  assertThrows(
    () =>
      game.play({
        type: 'movePiece',
        fromIndex: board.indexOf('-1,2,-1')!, // the opponent's king
        toIndex: board.indexOf('0,2,-2')!,
      }),
    Error,
    'Illegal move',
  );
});

Deno.test('a checkmated game reports the winner and offers no moves', () => {
  const { setup } = positionByName('checkmate');
  const game = new Game(setup.variant, fromPosition(makePosition(setup)));
  assertEquals(game.status, 'checkmate');
  assertEquals(game.winner, 1, 'player 1 delivered it');
  assertEquals(game.legalMoves().length, 0);
});
