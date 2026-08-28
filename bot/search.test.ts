/**
 * What a search has to be right about, in order of how badly it goes wrong when it isn't:
 * it must return a legal move, it must leave the position exactly as it found it, it must
 * see a mate that is one move away, and it must not hand over a piece to a recapture that
 * falls just past the depth it reached.
 *
 * The last of those is the one worth a test with a number in it, because it is the
 * difference quiescence makes and it is invisible from the outside: a bot without it plays
 * legal, plausible moves and loses a piece every few turns for no reason a watcher can see.
 *
 * Everything here bounds the search by nodes rather than by milliseconds. A test that
 * asks "what does it play in 300ms" asks a different question on every machine it runs on.
 */

import { assertEquals } from '@std/assert';

import {
  decodePiece,
  FORMATION_NAMES,
  formationInfo,
  type FormationName,
  formatMove,
  fromPosition,
  Game,
  generateLegalMoves,
  initialPosition,
  isLegal,
  makeMove,
  makePosition,
  type Move,
  MoveList,
  type PieceCode,
  type PlayerIndex,
  unmakeMove,
  unpackMove,
  type Variant,
} from '@gok/engine';

import { evaluate } from './eval.ts';
import { hashPosition } from './zobrist.ts';
import { MATE, search, TranspositionTable } from './search.ts';
import { BotPlayer, gameHistory } from './player.ts';
import { LEVELS } from './levels.ts';

const variantOf = (
  formation: FormationName,
  radius?: number,
  spawnsAvailable = 8,
): Variant => ({
  radius: radius ?? Math.max(formationInfo(formation).minRadius, 4),
  formation,
  spawnsAvailable,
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

const build = (
  pieces: Record<string, PieceCode>,
  options: {
    toMove?: PlayerIndex;
    spawns?: readonly [number, number];
    formation?: FormationName;
    radius?: number;
  } = {},
) =>
  fromPosition(makePosition({
    variant: variantOf(options.formation ?? 'monarchy', options.radius ?? 4, 0),
    playerToMove: options.toMove ?? 0,
    spawnsAvailable: [options.spawns?.[0] ?? 0, options.spawns?.[1] ?? 0],
    pieces,
  }));

Deno.test('the move returned is always one the generator offered', () => {
  for (const formation of FORMATION_NAMES) {
    const variant = variantOf(formation);
    const pos = initialPosition(variant);
    const random = rng(1234);
    const list = new MoveList();

    for (let ply = 0; ply < 60; ply++) {
      generateLegalMoves(pos, list);
      if (list.length === 0) break;

      const result = search(pos, { maxNodes: 3000, budgetMs: Infinity, maxDepth: 6 });
      assertEquals(
        isLegal(pos, result.move),
        true,
        `${formation} ply ${ply}: ${JSON.stringify(result.move)} is not legal`,
      );
      // `resign` is never generated (§8) — it is a thing a player does, not a move the
      // bot should ever discover.
      assertEquals(result.move.type === 'resign', false);

      makeMove(pos, list.at(Math.floor(random() * list.length)));
    }
  }
});

Deno.test('searching leaves the position exactly as it was', () => {
  // Every move made in the search is unmade, including the king index and the spawn
  // counts that recruitment moves. A search that corrupted the position would show up as
  // an illegal move several turns later, a long way from the cause.
  const pos = initialPosition(variantOf('triarchy', 4));
  const random = rng(99);
  const list = new MoveList();

  for (let ply = 0; ply < 20; ply++) {
    const before = {
      cells: Array.from(pos.cells),
      spawns: Array.from(pos.spawns),
      kingCells: Array.from(pos.kingCells),
      kingCount: Array.from(pos.kingCount),
      toMove: pos.playerToMove,
    };

    search(pos, { maxNodes: 5000, budgetMs: Infinity, maxDepth: 8 });

    assertEquals(Array.from(pos.cells), before.cells, `ply ${ply}: cells moved`);
    assertEquals(Array.from(pos.spawns), before.spawns, `ply ${ply}: spawns moved`);
    assertEquals(Array.from(pos.kingCells), before.kingCells, `ply ${ply}: kings moved`);
    assertEquals(Array.from(pos.kingCount), before.kingCount, `ply ${ply}: king count`);
    assertEquals(pos.playerToMove, before.toMove, `ply ${ply}: turn moved`);

    generateLegalMoves(pos, list);
    if (list.length === 0) break;
    makeMove(pos, list.at(Math.floor(random() * list.length)));
  }
});

Deno.test('a mate in one is found, and reported as a mate', () => {
  // Checkmate here is "the opponent has no legal move" (§6), which for a single-king
  // formation means taking their last king. The search has no separate mate detector: an
  // empty move list is the whole signal.
  const pos = build({ '0,0,0': 'k0', '1,0,-1': 'k1', '-2,0,2': 'p0' });

  const result = search(pos, { maxDepth: 4, budgetMs: Infinity });
  assertEquals(formatMove(pos, result.move), 'e5xf4#');
  assertEquals(result.mate, true, 'a forced win should be reported as one');
  // Exactly one ply from mate, not merely "some mate". The ply term is what makes the
  // bot finish a won game instead of finding a different mate every move.
  assertEquals(result.score, MATE - 1);

  // And the claim is true: after that move the opponent really has nothing.
  const undo = makeMove(pos, result.packed);
  const replies = new MoveList();
  generateLegalMoves(pos, replies);
  assertEquals(replies.length, 0);
  unmakeMove(pos, result.packed, undo);
});

Deno.test('mates that random play stumbles into are found by searching', () => {
  // Rather than hand-building a mate and hoping it is a fair example, play games out at
  // random and rewind one ply from every checkmate that happens. Each of those positions
  // is one where a mate in one provably exists — random play just found it — so the
  // search has to find one too. Positions no author would have thought to write down.
  let checked = 0;

  for (let seed = 0; seed < 60 && checked < 6; seed++) {
    const variant = variantOf('monarchy', 3, 4);
    const random = rng(seed * 7919 + 11);
    const pos = initialPosition(variant);
    const list = new MoveList();
    let previous: number[] | null = null;

    for (let ply = 0; ply < 90; ply++) {
      generateLegalMoves(pos, list);
      if (list.length === 0) break;

      previous = Array.from(pos.cells);
      const toMove = pos.playerToMove;
      const spawns = Array.from(pos.spawns);
      const move = list.at(Math.floor(random() * list.length));
      makeMove(pos, move);

      generateLegalMoves(pos, list);
      if (list.length > 0) continue;

      // The move just played was mate. Put the board back and make the search find it.
      const before = fromPosition({
        variant,
        playerToMove: toMove,
        cells: previous.map((c) => (c === 0 ? null : decodePiece(c))),
        spawnsAvailable: [spawns[0], spawns[1]],
      });
      const result = search(before, { maxDepth: 3, budgetMs: Infinity });
      assertEquals(result.mate, true, `seed ${seed}: missed a mate in one`);
      assertEquals(result.score, MATE - 1, `seed ${seed}: wrong distance to mate`);

      const undo = makeMove(before, result.packed);
      generateLegalMoves(before, list);
      assertEquals(list.length, 0, `seed ${seed}: the "mate" left replies`);
      unmakeMove(before, result.packed, undo);

      checked++;
      break;
    }
  }

  assertEquals(checked >= 3, true, `only found ${checked} mates to check`);
});

Deno.test('quiescence refuses a capture that a static evaluation ranks first', () => {
  // A king may capture anything and is recruited a spawn for doing it (§3), so taking a
  // defended pawn looks like a clear gain until the recapture. This is the exact position
  // where a depth-limited search without a quiescence pass hands over a king for a pawn.
  const pos = build({
    '0,0,0': 'k0',
    '-3,0,3': 'k0', // the spare king is what makes the capture legal at all (§6.1)
    '1,0,-1': 'p1', // the bait
    '2,0,-2': 'k1', // defending it
    '3,-3,0': 'k1',
    '-2,2,0': 'p0',
  }, { formation: 'diarchy' });

  // What a greedy player does: rank every move by the position it leaves behind.
  const list = new MoveList();
  generateLegalMoves(pos, list);
  let greedy = list.at(0);
  let greedyScore = -Infinity;
  for (let i = 0; i < list.length; i++) {
    const move = list.at(i);
    const undo = makeMove(pos, move);
    const score = -evaluate(pos);
    unmakeMove(pos, move, undo);
    if (score > greedyScore) {
      greedyScore = score;
      greedy = move;
    }
  }
  assertEquals(
    formatMove(pos, unpackMove(greedy)),
    'e5xf4',
    'the trap should be the most attractive move to a static evaluation',
  );

  // Even at a depth of one, the quiescence pass sees the recapture and declines.
  for (const maxDepth of [1, 2, 4]) {
    const result = search(pos, { maxDepth, budgetMs: Infinity });
    assertEquals(
      result.packed === greedy,
      false,
      `depth ${maxDepth}: took the poisoned pawn`,
    );
  }
});

Deno.test('a node budget is honoured, and produces the same move every run', () => {
  const pos = initialPosition(variantOf('monarchy', 4));
  const first = search(pos, { maxNodes: 20_000, budgetMs: Infinity });
  const second = search(pos, { maxNodes: 20_000, budgetMs: Infinity });

  assertEquals(first.nodes <= 20_000 + 1, true, `searched ${first.nodes} nodes`);
  assertEquals(first.packed, second.packed, 'the same budget should give the same move');
  assertEquals(first.score, second.score);
});

Deno.test('a time budget is honoured, on a clock the test controls', () => {
  // A fake clock, because asking a test to assert on real elapsed time is asking it to
  // fail on a busy machine.
  let ticks = 0;
  const clock = () => {
    // Each reading jumps a long way, so the search runs out of time almost at once and
    // still has to come back with something legal.
    ticks += 40;
    return ticks;
  };

  const pos = initialPosition(variantOf('monarchy', 4));
  const result = search(pos, { budgetMs: 100, maxDepth: 30, now: clock });

  assertEquals(isLegal(pos, result.move), true, 'an aborted search still has to move');
  assertEquals(result.depth >= 1, true);
});

Deno.test('a losing bot takes a repetition when one is offered', () => {
  // The search scores a position it has already reached as a draw (§8.1), which is what
  // stops it shuffling when it is winning — and what makes it shuffle deliberately when
  // it is not. Testing the second is the easier way to prove the first is wired up.
  const pos = build({
    '0,0,0': 'k0',
    '4,0,-4': 'k1',
    '4,-1,-3': 'p1',
    '3,1,-4': 'p1',
    '2,2,-4': 'p1',
  });

  const bare = search(pos, { maxDepth: 4, budgetMs: Infinity });
  assertEquals(bare.score < -100, true, `expected to be losing, scored ${bare.score}`);

  // Mark the position after its chosen move as one the game has already been in.
  const undo = makeMove(pos, bare.packed);
  const repeated = hashPosition(pos);
  unmakeMove(pos, bare.packed, undo);

  const history = new Map([[repeated[0], repeated[1]]]);
  const withDraw = search(pos, { maxDepth: 4, budgetMs: Infinity, history });

  assertEquals(withDraw.packed, bare.packed, 'the drawing move is now the best one');
  assertEquals(withDraw.score, 0, 'and it is worth exactly a draw');
});

Deno.test('the bot beats a random mover from both seats', () => {
  // The only test here that measures playing strength rather than a specific claim about
  // it. Everything else could pass while the bot plays nonsense; this could not.
  const variant = variantOf('monarchy', 4, 6);
  let wins = 0;
  const games = 4;

  for (let g = 0; g < games; g++) {
    const botSeat = (g % 2) as PlayerIndex;
    const random = rng(1000 + g);
    const game = new Game(variant);
    // Bounded by nodes, not by milliseconds, so this measures the same bot on every
    // machine. `BotPlayer` and its time budgets are covered separately.
    const table = new TranspositionTable();
    const list = new MoveList();

    while (!game.isOver && game.log.length < 100) {
      let move: Move;
      if (game.position.playerToMove === botSeat) {
        move = search(game.position, {
          maxNodes: 6000,
          budgetMs: Infinity,
          maxDepth: 12,
          table,
          history: gameHistory(variant, game.log),
        }).move;
      } else {
        generateLegalMoves(game.position, list);
        move = unpackMove(list.at(Math.floor(random() * list.length)));
      }
      game.play(move);
    }

    if (game.status === 'checkmate' && game.winner === botSeat) {
      wins++;
      continue;
    }
    // An unfinished game counts only if the bot is unambiguously on top. A random mover
    // will not resign, and 100 plies is not always enough to finish it off.
    const ahead = botSeat === game.position.playerToMove
      ? evaluate(game.position)
      : -evaluate(game.position);
    if (ahead > 400) wins++;
  }

  assertEquals(wins, games, `the bot only came out ahead in ${wins} of ${games} games`);
});

Deno.test('the transposition table survives between moves without changing the answer', () => {
  // Keeping the table is worth about a ply of depth. It is only worth having if a table
  // carried over from an earlier position cannot make the search wrong, which is what the
  // verification half of the hash is for.
  const variant = variantOf('monarchy', 4);
  const game = new Game(variant);
  const shared = new TranspositionTable();

  for (let ply = 0; ply < 8; ply++) {
    const withTable = search(game.position, {
      maxNodes: 8000,
      budgetMs: Infinity,
      table: shared,
    });
    const fresh = search(game.position, {
      maxNodes: 8000,
      budgetMs: Infinity,
      table: new TranspositionTable(),
    });

    // Not the same move necessarily — a warm table searches further within the same node
    // budget — but it must be a real move and a sane score either way.
    assertEquals(isLegal(game.position, withTable.move), true);
    assertEquals(Math.abs(withTable.score - fresh.score) < 600, true, `ply ${ply}`);

    game.play(withTable.move);
    if (game.isOver) break;
  }
});

Deno.test('difficulty is a budget and some noise, and nothing else', () => {
  // Named levels are the only thing a player sees, so the ordering has to be real: each
  // one thinks for longer and misjudges less than the one below it.
  for (let i = 1; i < LEVELS.length; i++) {
    const lower = LEVELS[i - 1];
    const upper = LEVELS[i];
    assertEquals(upper.budgetMs > lower.budgetMs, true, `${upper.id} budget`);
    assertEquals(upper.maxDepth > lower.maxDepth, true, `${upper.id} depth`);
    assertEquals(upper.noise <= lower.noise, true, `${upper.id} noise`);
  }
  assertEquals(LEVELS[LEVELS.length - 1].noise, 0, 'the top level should not guess');
});

Deno.test('noise moves the evaluation without making the search unstable', () => {
  // The same position must be worth the same thing every time it is visited inside a
  // search, or the table starts disagreeing with the tree it came from. Deriving the
  // noise from the position's own hash is what guarantees it, and running the identical
  // search twice is what proves it.
  const pos = initialPosition(variantOf('monarchy', 4));

  const a = search(pos, { maxNodes: 12_000, budgetMs: Infinity, noise: 80 });
  const b = search(pos, { maxNodes: 12_000, budgetMs: Infinity, noise: 80 });
  assertEquals(a.packed, b.packed);
  assertEquals(a.score, b.score);

  const quiet = search(pos, { maxNodes: 12_000, budgetMs: Infinity, noise: 0 });
  assertEquals(quiet.score !== a.score, true, 'noise should actually change something');
});

Deno.test('a BotPlayer keeps its table across moves and still plays legally', () => {
  // The one piece of state the bot carries between moves. Worth about a ply of depth, and
  // worth nothing at all if a table filled in one position can produce an illegal move in
  // another — which is what the verification half of the hash exists to prevent.
  const variant = variantOf('monarchy', 4, 6);
  const game = new Game(variant);
  const bot = new BotPlayer('gentle');

  for (let ply = 0; ply < 10 && !game.isOver; ply++) {
    const result = bot.choose(game.position, gameHistory(variant, game.log));
    assertEquals(isLegal(game.position, result.move), true, `ply ${ply}`);
    game.play(result.move);
  }

  assertEquals(game.log.length > 0, true);

  // Changing difficulty mid-game is allowed and must not invalidate what it has learned:
  // the entries are facts about positions, not opinions about how long to think.
  bot.setLevel('steady');
  assertEquals(bot.id, 'steady');
  assertEquals(isLegal(game.position, bot.choose(game.position).move), true);
});
