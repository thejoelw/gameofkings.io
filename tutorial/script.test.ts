/**
 * A tutorial that has quietly broken is worse than no tutorial, and the 2023 build
 * shipped one that could not run at all with nothing to notice. So the script is checked
 * rather than clicked through: every task must be satisfiable by a move the engine
 * actually offers, in the position the script has built by the time it is asked for.
 */

import { assertEquals, assertNotEquals } from '@std/assert';

import {
  getBoard,
  isCheckmate,
  isInCheck,
  legalMoves,
  type Move,
  ownerOf,
} from '@gok/engine';

import { SCRIPT } from './script.ts';
import { isSetup, satisfies } from './steps.ts';
import { LEARNER, TUTORIAL_VARIANT, TutorialRun } from './run.ts';

/** Timers the test drives by hand, so a `wait` step is instant. */
class ManualTimers {
  private handle = 1;
  private readonly queue = new Map<number, () => void>();

  schedule = (fn: () => void, _ms: number): number => {
    const id = this.handle++;
    this.queue.set(id, fn);
    return id;
  };
  cancel = (handle: number): void => {
    this.queue.delete(handle);
  };

  /** Fire everything currently pending, repeatedly, until nothing is left. */
  flush(): void {
    for (let guard = 0; guard < 100 && this.queue.size > 0; guard++) {
      const pending = [...this.queue.entries()];
      this.queue.clear();
      for (const [, fn] of pending) fn();
    }
  }
}

const board = getBoard(TUTORIAL_VARIANT.radius);

/** A run of the script, with the timers under the test's control. */
function start() {
  const timers = new ManualTimers();
  const run = new TutorialRun(SCRIPT, () => {}, timers);
  return { run, timers };
}

/** The first legal move satisfying the pattern, or undefined if there is none. */
function solve(run: TutorialRun): Move | undefined {
  const view = run.view;
  if (!view.awaiting) return undefined;
  const before = view.position;

  return legalMoves(before).find((move) =>
    satisfies(view.awaiting!, move, {
      indexOf: (key) => board.indexOf(key),
      adjacent: (from, to) => {
        for (let dir = 0; dir < 6; dir++) {
          if (board.neighborOf(from, dir) === to) return true;
        }
        return false;
      },
      occupantBefore: (cell) => before.cells[cell],
    })
  );
}

Deno.test('the whole script can be played to the end', () => {
  // The load-bearing test. Walk every task, solving each one with a move the engine
  // itself offers — so a setup that makes a task impossible fails here rather than in
  // front of a learner with no way forward.
  const { run, timers } = start();
  let solved = 0;

  for (let guard = 0; guard < 100; guard++) {
    timers.flush();
    if (!run.view.awaiting) break;

    const move = solve(run);
    assertNotEquals(
      move,
      undefined,
      `task ${solved + 1} has no legal move that satisfies it: ` +
        `${JSON.stringify(run.view.awaiting)}`,
    );

    assertEquals(run.play(move!), true, `task ${solved + 1} rejected its own solution`);
    solved++;
  }

  timers.flush();
  assertEquals(run.view.awaiting, undefined, 'the script should have run out of tasks');
  assertEquals(run.view.finished, true);
  assertEquals(solved, run.view.progress.total, 'every task should have been solved');
  assertEquals(solved > 8, true, `only ${solved} tasks — the script has lost its middle`);

  // Nothing of the last task should outlive it. The nudge and the hint are set when a
  // task begins and were only ever cleared by the *next* task beginning, so the finished
  // tutorial sat under an orange instruction to make a move the learner had already made,
  // with its hint still ringed on a board that had moved past it.
  assertEquals(run.view.nudge, undefined, 'a finished tutorial is still instructing');
  assertEquals(run.view.hint, [], 'a finished tutorial is still pointing at cells');
});

Deno.test('a solved task takes its hint and its nudge with it', () => {
  // The same property one task at a time, so a failure names the beat rather than just
  // the end of the script.
  const { run, timers } = start();

  for (let guard = 0; guard < 100; guard++) {
    timers.flush();
    if (!run.view.awaiting) break;

    // Ask for the hint, so there is definitely something to leave behind.
    run.showHint();
    assertNotEquals(run.view.hint.length + (run.view.nudge ? 1 : 0), 0);

    const before = run.view.progress.done;
    run.play(solve(run)!);
    assertEquals(run.view.progress.done, before + 1);

    // Either the next task has set its own, or there is none — never the previous one's.
    if (!run.view.awaiting) {
      assertEquals(run.view.nudge, undefined);
      assertEquals(run.view.hint, []);
    }
  }
});

Deno.test('every setup is a position the learner can actually move in', () => {
  // A side with no kings has already lost and is offered nothing, which is correct and
  // was how several of the 2020 teaching positions were built.
  const { run, timers } = start();

  for (let guard = 0; guard < 100; guard++) {
    timers.flush();
    if (!run.view.awaiting) break;

    const view = run.view;
    assertEquals(
      view.legalMoves.length > 0,
      true,
      'a task was reached in a position with no legal moves at all',
    );
    assertEquals(
      view.position.playerToMove,
      LEARNER,
      'it must always be the learner to move',
    );

    const kings = view.position.kingCount[LEARNER];
    assertEquals(kings > 0, true, 'the learner must always have a king on the board');

    run.play(solve(run)!);
  }
});

Deno.test('every setup places its pieces on the board it is given', () => {
  // `makePosition` throws on an off-board coordinate, so simply constructing the run
  // proves every literal in the script fits a radius-5 board. This pins the radius too:
  // shrinking it would break the script loudly rather than silently.
  const setups = SCRIPT.filter(isSetup);
  assertEquals(setups.length > 5, true);

  for (const { setup } of setups) {
    for (const key of Object.keys(setup.cells)) {
      assertNotEquals(
        board.indexOf(key),
        undefined,
        `${key} is off a radius-${TUTORIAL_VARIANT.radius} board`,
      );
    }
  }
});

Deno.test('the bow beats really do require a bow', () => {
  // If a `glide` task could be satisfied by an ordinary one-cell step, the lesson would
  // teach nothing — the point is that the shot travels further than a step can.
  const { run, timers } = start();
  let glidesChecked = 0;

  for (let guard = 0; guard < 100; guard++) {
    timers.flush();
    const view = run.view;
    if (!view.awaiting) break;

    if (view.awaiting.glide) {
      const move = solve(run)!;
      assertEquals(move.type, 'movePiece');
      if (move.type === 'movePiece') {
        let adjacent = false;
        for (let dir = 0; dir < 6; dir++) {
          if (board.neighborOf(move.fromIndex, dir) === move.toIndex) adjacent = true;
        }
        assertEquals(adjacent, false, 'a bow task was solvable by a single step');
        assertEquals(
          view.position.cells[move.toIndex] !== 0,
          true,
          'the bow tasks capture something',
        );
      }
      glidesChecked++;
    }

    run.play(solve(run)!);
  }

  assertEquals(glidesChecked, 2, 'the script should teach the bow twice');
});

Deno.test('the check beat is really check, and the mate beat is really mate', () => {
  const { run, timers } = start();
  let sawCheck = false;
  let sawMate = false;

  for (let guard = 0; guard < 100; guard++) {
    timers.flush();
    const view = run.view;
    if (!view.awaiting) break;

    if (isInCheck(view.position)) sawCheck = true;

    // Identify the mate beat by its own pattern rather than by looking for *any* move
    // that leaves the opponent stuck. Taking a lone king also leaves them with no legal
    // moves — beat seven does exactly that — so a loose check here would pass even if
    // the checkmate position had stopped being checkmate.
    const isMateBeat = view.awaiting.to === '-1,0,1' && view.awaiting.from === '-2,0,2';

    run.play(solve(run)!);

    if (isMateBeat) {
      const after = run.view.position;
      assertEquals(
        after.kingCount[1] > 0,
        true,
        'the mated player must still have a king — otherwise this is a capture, not mate',
      );
      const opponentToMove = { ...after, playerToMove: 1 as const };
      assertEquals(
        isCheckmate(opponentToMove as typeof after),
        true,
        'the checkmate beat did not produce checkmate',
      );
      sawMate = true;
    }
  }

  assertEquals(sawCheck, true, 'no beat actually puts the learner in check');
  assertEquals(sawMate, true, 'the checkmate beat was never reached');
});

Deno.test('a wrong move is played but does not advance the script', () => {
  // Deliberate: a task may take several moves to walk into, and refusing everything but
  // the last one would make the board feel broken. Wandering costs you the position,
  // which is what `resetTask` is for.
  const { run, timers } = start();
  timers.flush();

  const wrong = legalMoves(run.view.position).find((m) =>
    m.type === 'movePiece' && !satisfies(run.view.awaiting!, m, {
      indexOf: (k) => board.indexOf(k),
      adjacent: () => false,
      occupantBefore: () => 0,
    })
  );

  const before = run.view.progress.done;
  if (wrong) {
    assertEquals(run.play(wrong), false, 'a non-matching move must not advance');
    assertEquals(run.view.progress.done, before);
    assertEquals(run.view.awaiting !== undefined, true, 'still waiting on the same task');
  }
});

Deno.test('a task can be put back the way it started', () => {
  const { run, timers } = start();
  timers.flush();

  // Walk to the first task that has a setup behind it, then wreck it and restore it.
  const before = Array.from(run.view.position.cells);
  const move = legalMoves(run.view.position).find((m) => m.type === 'movePiece')!;
  run.play(move);
  assertNotEquals(
    Array.from(run.view.position.cells),
    before,
    'the move should have landed',
  );

  run.resetTask();
  assertEquals(
    Array.from(run.view.position.cells),
    before,
    'reset should restore the setup',
  );
});

Deno.test('restarting returns to the first task', () => {
  const { run, timers } = start();
  timers.flush();
  const first = run.view.awaiting;

  for (let i = 0; i < 3; i++) {
    timers.flush();
    if (!run.view.awaiting) break;
    run.play(solve(run)!);
  }
  assertEquals(run.view.progress.done > 0, true);

  run.restart();
  timers.flush();
  assertEquals(run.view.progress.done, 0);
  assertEquals(run.view.awaiting, first);
  assertEquals(run.view.transcript.length > 0, true, 'and it says hello again');
});

Deno.test('the learner only ever commands their own pieces', () => {
  const { run, timers } = start();

  for (let guard = 0; guard < 100; guard++) {
    timers.flush();
    const view = run.view;
    if (!view.awaiting) break;

    for (const move of view.legalMoves) {
      if (move.type !== 'movePiece') continue;
      assertEquals(
        ownerOf(view.position.cells[move.fromIndex]),
        LEARNER,
        'a move was offered for a piece the learner does not own',
      );
    }
    run.play(solve(run)!);
  }
});
