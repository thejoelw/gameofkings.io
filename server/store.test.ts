/**
 * The store's contract, and the one risky coupling in it: moves are persisted as
 * notation, so a game is only recoverable if notation round-trips. That is worth a
 * proper test rather than a spot check.
 */

import { assertEquals, assertNotEquals } from '@std/assert';

import { formatMove, Game, parseMove, type Variant } from '@gok/engine';
import { INITIAL_RATING, type PlayedMove } from '@gok/shared';

import { migrate, openDatabase } from './db.ts';
import { MIGRATIONS } from './migrations.ts';
import { Store } from './store.ts';
import { computeClocks, LAG_GRACE_MS } from '@gok/shared';

const VARIANT: Variant = {
  radius: 4,
  formation: 'monarchy',
  spawnsAvailable: 12,
  timeInitialMs: 300_000,
  timeIncrementMs: 5_000,
  stakes: 1,
};

const withStore = (body: (store: Store) => void): void => {
  const store = new Store(openDatabase({ path: ':memory:' }));
  try {
    body(store);
  } finally {
    store.close();
  }
};

/** Deterministic PRNG so a failure is reproducible. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

Deno.test('migrations are idempotent', () => {
  const db = openDatabase({ path: ':memory:' });
  const version = () =>
    (db.prepare('pragma user_version').get() as { user_version: number })
      .user_version;
  assertEquals(version(), MIGRATIONS.length);

  // Re-running the migrator on an up-to-date database must do nothing at all.
  assertEquals(migrate(db), MIGRATIONS.length);
  assertEquals(version(), MIGRATIONS.length);
  db.close();
});

Deno.test('a user is found by any of their keys', () => {
  withStore((store) => {
    const created = store.createUser('u1', 'Alice', 'key-a', 1000);
    assertEquals(created?.username, 'Alice');
    assertEquals(created?.registered, false, 'a guest has no password');
    assertEquals(created?.rating, INITIAL_RATING);

    assertEquals(store.userByKey('key-a')?.id, 'u1');
    assertEquals(store.userByKey('key-b'), undefined);

    // Logging in on a second device binds that device's key to the same account.
    store.linkKey('key-b', 'u1', 2000);
    assertEquals(store.userByKey('key-b')?.id, 'u1');

    store.linkKey('key-b', 'u1', 3000); // idempotent
    assertEquals(store.userByKey('key-b')?.id, 'u1');

    // Re-pointing is the whole job: a device arrives as a guest and logs in, and its
    // key has to stop meaning the guest account or the next connection reverts to it.
    store.createUser('u2', 'Bob', 'key-c', 1000);
    store.linkKey('key-c', 'u1', 4000);
    assertEquals(store.userByKey('key-c')?.id, 'u1');
  });
});

Deno.test('usernames are unique regardless of case', () => {
  withStore((store) => {
    store.createUser('u1', 'Alice', 'key-a', 1000);
    // Two players called Alice in the same lobby is impersonation, not a collision.
    assertEquals(store.createUser('u2', 'ALICE', 'key-b', 1000), undefined);

    store.createUser('u2', 'Bob', 'key-b', 1000);
    assertEquals(store.setUsername('u2', 'alice'), false, 'renaming into a taken name');
    assertEquals(store.userById('u2')?.username, 'Bob', 'and the old name survives');

    assertEquals(store.setUsername('u2', 'Robert'), true);
    assertEquals(store.userByUsername('ROBERT')?.id, 'u2');
  });
});

Deno.test('registering marks the account recoverable', () => {
  withStore((store) => {
    store.createUser('u1', 'Alice', 'key-a', 1000);
    assertEquals(store.userById('u1')?.registered, false);
    assertEquals(store.passwordHash('u1'), undefined);

    store.setPassword('u1', 'pbkdf2$sha256$1$aa$bb');
    assertEquals(store.userById('u1')?.registered, true);
    assertEquals(store.passwordHash('u1'), 'pbkdf2$sha256$1$aa$bb');
  });
});

Deno.test('a whole game survives a round trip through the database', () => {
  // The load-bearing test for storing notation instead of cell indices: play a real
  // game, persist only its move names, then replay it out of a *fresh* store and check
  // the reconstructed position is identical move for move.
  withStore((store) => {
    store.createUser('u1', 'Alice', 'key-a', 1000);
    store.createUser('u2', 'Bob', 'key-b', 1000);
    store.createMatch({
      id: 'm1',
      variant: VARIANT,
      players: ['u1', 'u2'],
      startedAt: 10_000,
    });

    const random = rng(20260827);
    const game = new Game(VARIANT);
    const expected: string[] = [];

    for (let ply = 0; ply < 24 && !game.isOver; ply++) {
      const moves = game.legalMoves().filter((m) =>
        m.type !== 'pass' && m.type !== 'resign'
      );
      if (moves.length === 0) break;
      const move = moves[Math.floor(random() * moves.length)];

      // The name is taken in the position the move is played from, which is exactly the
      // information the reader will have when replaying it.
      const san = formatMove(game.position, move);
      expected.push(san);
      store.appendMove('m1', ply, { san, at: 10_000 + (ply + 1) * 3_000 });
      game.play(move);
    }

    assertEquals(expected.length > 10, true, 'the game should have gone somewhere');

    const loaded = store.matchById('m1')!;
    assertEquals(loaded.moves.map((m) => m.san), expected);

    // Replay the stored names, which is what the server does at boot. Each must be
    // legal in the position its predecessors produced — nothing else is stored.
    const replay = new Game(VARIANT);
    for (const { san } of loaded.moves) {
      const move = parseMove(replay.position, san);
      assertNotEquals(move, undefined, `stored move ${san} is not legal on replay`);
      replay.play(move!);
    }

    assertEquals(Array.from(replay.position.cells), Array.from(game.position.cells));
    assertEquals(Array.from(replay.position.spawns), Array.from(game.position.spawns));
    assertEquals(replay.status, game.status);
  });
});

Deno.test('clocks are recomputed from the log, not stored', () => {
  withStore((store) => {
    store.createUser('u1', 'Alice', 'key-a', 1000);
    store.createUser('u2', 'Bob', 'key-b', 1000);
    store.createMatch({
      id: 'm1',
      variant: VARIANT,
      players: ['u1', 'u2'],
      startedAt: 0,
    });

    // Two untimed opening moves, then player 0 thinks for 30s and player 1 for 10s.
    const played: PlayedMove[] = [
      { san: 'a-b', at: 1_000 },
      { san: 'c-d', at: 2_000 },
      { san: 'e-f', at: 32_000 },
      { san: 'g-h', at: 42_000 },
    ];
    played.forEach((m, ply) => store.appendMove('m1', ply, m));

    const loaded = store.matchById('m1')!;
    const direct = computeClocks(VARIANT, played, 0);
    assertEquals(
      loaded.clocks,
      direct.clocks,
      'the store must not invent its own answer',
    );
    assertEquals(loaded.turnStartedAt, 42_000);

    // 30s spent minus the lag grace, plus the 5s increment.
    assertEquals(loaded.clocks[0], 300_000 - (30_000 - LAG_GRACE_MS) + 5_000);
    assertEquals(loaded.clocks[1], 300_000 - (10_000 - LAG_GRACE_MS) + 5_000);
  });
});

Deno.test('only finished, played matches show up as recent', () => {
  withStore((store) => {
    store.createUser('u1', 'Alice', 'key-a', 1000);
    store.createUser('u2', 'Bob', 'key-b', 1000);
    for (const id of ['m1', 'm2', 'm3']) {
      store.createMatch({ id, variant: VARIANT, players: ['u1', 'u2'], startedAt: 0 });
    }

    assertEquals(store.liveMatches().map((m) => m.id), ['m1', 'm2', 'm3']);

    store.finishMatch('m1', 'checkmate', 0, 5_000);
    store.finishMatch('m2', 'aborted', null, 6_000);

    assertEquals(
      store.liveMatches().map((m) => m.id),
      ['m3'],
      'finished matches drop out',
    );
    assertEquals(
      store.recentMatchIds(16),
      ['m1'],
      'an aborted match is not worth listing',
    );
  });
});

Deno.test('two moves cannot claim the same ply', () => {
  // The primary key is what enforces move ordering, so a race between two connections
  // cannot interleave into a corrupt log.
  withStore((store) => {
    store.createUser('u1', 'Alice', 'key-a', 1000);
    store.createUser('u2', 'Bob', 'key-b', 1000);
    store.createMatch({
      id: 'm1',
      variant: VARIANT,
      players: ['u1', 'u2'],
      startedAt: 0,
    });

    store.appendMove('m1', 0, { san: 'a-b', at: 1 });
    let threw = false;
    try {
      store.appendMove('m1', 0, { san: 'c-d', at: 2 });
    } catch {
      threw = true;
    }
    assertEquals(threw, true);
    assertEquals(store.matchById('m1')!.moves.length, 1);
  });
});
