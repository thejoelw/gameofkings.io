/**
 * Running a match: the clocks, the end conditions, what a client ends up believing, and
 * what survives a restart.
 */

import { assertEquals, assertNotEquals } from '@std/assert';

import { Game, parseMove } from '@gok/engine';
import {
  type LobbyState,
  matchChannel,
  type MatchState,
  reduceLobby,
  reduceMatch,
} from '@gok/shared';

import { ABORT_TIMEOUT_MS, LAG_GRACE_MS } from '@gok/shared';
import { ROOM_TTL_MS } from './hub.ts';
import {
  Harness,
  liveMatchIds,
  openChallengeId,
  startMatch,
  VARIANT,
} from './testing.ts';

Deno.test('a played game leaves the client believing exactly what the server does', async () => {
  // The reason the reducers live in `shared/`: apply the events a client actually
  // received and the result must be the server's own state, field for field. In 2023
  // the two sides had separate paths into match state and could differ silently.
  const h = new Harness();
  const [alice, bob] = await h.pair();
  const { matchId, players, follower } = await startMatch(h, alice, bob);

  for (const client of players) {
    await client.send({ t: 'sub', ch: matchChannel(matchId) });
  }

  for (let ply = 0; ply < 16; ply++) {
    const mover = players[ply % 2];
    const san = follower.pick(ply);
    h.clock.advance(4_000);
    await mover.send({ t: 'move', matchId, san });
    follower.play(san);
    assertEquals(mover.errors().length, 0, `ply ${ply}: ${mover.lastError()}`);
  }

  const server = h.app.match(matchId)!;
  assertEquals(server.moves.length, 16);

  for (const client of players) {
    const view = client.view<MatchState>(matchChannel(matchId), reduceMatch)!;
    assertEquals(view, server, 'a client applying the shared reducers must agree');
  }

  // And the position both sides derive from that log is the game actually played.
  const replay = new Game(VARIANT);
  for (const { san } of server.moves) replay.play(parseMove(replay.position, san)!);
  assertEquals(
    Array.from(replay.position.cells),
    Array.from(follower.game.position.cells),
  );

  h.close();
});

Deno.test('every channel numbers its events without a gap', async () => {
  // The client detects a missed event by its sequence number and resubscribes. That
  // only works if the server never skips one.
  const h = new Harness();
  const [alice, bob] = await h.pair();
  await alice.send({ t: 'sub', ch: 'lobby' });
  const { matchId, players, follower } = await startMatch(h, alice, bob);
  await alice.send({ t: 'sub', ch: matchChannel(matchId) });

  for (let ply = 0; ply < 6; ply++) {
    const san = follower.pick(ply);
    await players[ply % 2].send({ t: 'move', matchId, san });
    follower.play(san);
  }

  const perChannel = new Map<string, number[]>();
  for (const message of alice.received) {
    if (message.t === 'reset') perChannel.set(message.ch, [message.seq]);
    else if (message.t === 'ev') perChannel.get(message.ch)?.push(message.seq);
  }

  assertEquals(perChannel.size, 2, 'lobby and the match');
  for (const [channel, seqs] of perChannel) {
    for (let i = 1; i < seqs.length; i++) {
      assertEquals(seqs[i], seqs[i - 1] + 1, `${channel} skipped from ${seqs[i - 1]}`);
    }
  }

  h.close();
});

Deno.test('the clock charges thinking time and pays the increment', async () => {
  const h = new Harness();
  const [alice, bob] = await h.pair();
  const { matchId, players, follower } = await startMatch(h, alice, bob);

  // The first move from each side is untimed — until both have played, the match is
  // still notional and it is the abort timer that applies.
  for (let ply = 0; ply < 2; ply++) {
    const san = follower.pick(ply);
    h.clock.advance(60_000);
    await players[ply % 2].send({ t: 'move', matchId, san });
    follower.play(san);
  }
  assertEquals(h.app.match(matchId)!.clocks, [
    VARIANT.timeInitialMs,
    VARIANT.timeInitialMs,
  ]);

  // Now player 0 thinks for 30 seconds.
  const san = follower.pick(2);
  h.clock.advance(30_000);
  await players[0].send({ t: 'move', matchId, san });
  follower.play(san);

  const after = h.app.match(matchId)!;
  assertEquals(
    after.clocks[0],
    VARIANT.timeInitialMs - (30_000 - LAG_GRACE_MS) + VARIANT.timeIncrementMs,
  );
  assertEquals(
    after.clocks[1],
    VARIANT.timeInitialMs,
    "the opponent's clock is untouched",
  );

  h.close();
});

Deno.test('running out of time loses the game', async () => {
  const h = new Harness();
  const [alice, bob] = await h.pair();
  const { matchId, players, follower } = await startMatch(h, alice, bob);
  await players[0].send({ t: 'sub', ch: matchChannel(matchId) });

  for (let ply = 0; ply < 2; ply++) {
    const san = follower.pick(ply);
    await players[ply % 2].send({ t: 'move', matchId, san });
    follower.play(san);
  }

  // Player 0 sits on it.
  h.clock.advance(VARIANT.timeInitialMs + LAG_GRACE_MS + 1);

  const match = h.app.match(matchId)!;
  assertEquals(match.status, 'timeout');
  assertEquals(match.winner, 1, 'the player who did not flag wins');
  assertEquals(
    liveMatchIds(h).includes(matchId),
    false,
    'and the lobby stops listing it',
  );

  // The client was told, not left waiting.
  const view = players[0].view<MatchState>(matchChannel(matchId), reduceMatch)!;
  assertEquals(view.status, 'timeout');
  assertEquals(view.winner, 1);

  h.close();
});

Deno.test('a move that arrives after the flag has fallen does not save it', async () => {
  // Otherwise a player could hold a winning move until after their time expired and
  // still play it, which is the whole reason the clock is server-side.
  const h = new Harness();
  const [alice, bob] = await h.pair();
  const { matchId, players, follower } = await startMatch(h, alice, bob);

  for (let ply = 0; ply < 2; ply++) {
    const san = follower.pick(ply);
    await players[ply % 2].send({ t: 'move', matchId, san });
    follower.play(san);
  }

  // Stop the timer firing so the *move path* has to make the call on its own.
  h.app.close();
  h.clock.advance(VARIANT.timeInitialMs * 2);

  await players[0].send({ t: 'move', matchId, san: follower.pick(2) });
  assertEquals(h.app.match(matchId)!.status, 'timeout');
  assertEquals(h.app.match(matchId)!.winner, 1);
  assertEquals(h.app.match(matchId)!.moves.length, 2, 'the late move is not recorded');

  h.close();
});

Deno.test('a match nobody plays is aborted rather than won', async () => {
  // Joining a game and walking away should not hand out a rating point.
  const h = new Harness();
  const [alice, bob] = await h.pair();
  const { matchId } = await startMatch(h, alice, bob);

  h.clock.advance(ABORT_TIMEOUT_MS + 1);

  const match = h.app.match(matchId)!;
  assertEquals(match.status, 'aborted');
  assertEquals(match.winner, null);

  const lobby = h.app.hub.peek('lobby')!.state as LobbyState;
  assertEquals(lobby.live.length, 0);
  assertEquals(lobby.recent.length, 0, 'an abandoned match is not worth listing');

  h.close();
});

Deno.test('resigning ends the match and awards the opponent', async () => {
  const h = new Harness();
  const [alice, bob] = await h.pair();
  const { matchId, players, follower } = await startMatch(h, alice, bob);

  const san = follower.pick(0);
  await players[0].send({ t: 'move', matchId, san });
  follower.play(san);

  await players[1].send({ t: 'move', matchId, san: 'resign' });

  const match = h.app.match(matchId)!;
  assertEquals(match.status, 'resignation');
  assertEquals(match.winner, 0);

  h.close();
});

Deno.test('ratings settle when the match does, and not before', async () => {
  const h = new Harness();
  const [alice, bob] = await h.pair();
  const { matchId, players, follower } = await startMatch(h, alice, bob);

  const before = players.map((p) => h.store.userById(p.userId)!.rating.mean);

  const san = follower.pick(0);
  await players[0].send({ t: 'move', matchId, san });
  follower.play(san);
  assertEquals(
    players.map((p) => h.store.userById(p.userId)!.rating.mean),
    before,
    'nothing settles mid-game',
  );

  await players[1].send({ t: 'move', matchId, san: 'resign' });

  const after = players.map((p) => h.store.userById(p.userId)!.rating.mean);
  assertEquals(after[0] > before[0], true, 'the winner gains');
  assertEquals(after[1] < before[1], true, 'the loser drops');

  h.close();
});

Deno.test('an unrated variant leaves ratings alone', async () => {
  const h = new Harness();
  const [alice, bob] = await h.pair();
  await alice.send({ t: 'challenge', variant: { ...VARIANT, stakes: 0 } });
  await bob.send({ t: 'accept', id: openChallengeId(h) });

  const matchId = liveMatchIds(h)[0];
  const match = h.app.match(matchId)!;
  const seat = (index: number) =>
    [alice, bob].find((c) => c.userId === match.players[index])!;
  const before = [alice, bob].map((c) => h.store.userById(c.userId)!.rating);

  await seat(0).send({ t: 'move', matchId, san: 'resign' });

  assertEquals(h.app.match(matchId)!.status, 'resignation');
  assertEquals([alice, bob].map((c) => h.store.userById(c.userId)!.rating), before);

  h.close();
});

// --- surviving a restart --------------------------------------------------

Deno.test('a live match comes back after a restart', async () => {
  // The 2023 server kept every clock in memory and nothing on disk, so a restart lost
  // every game in progress. This is the test that says it no longer does.
  let h = new Harness();
  const [alice, bob] = await h.pair();
  const { matchId, players, follower } = await startMatch(h, alice, bob);

  for (let ply = 0; ply < 4; ply++) {
    const san = follower.pick(ply);
    h.clock.advance(10_000);
    await players[ply % 2].send({ t: 'move', matchId, san });
    follower.play(san);
  }
  const before = h.app.match(matchId)!;

  h = h.restart();

  const after = h.app.match(matchId)!;
  assertEquals(after.moves, before.moves, 'the log is the source of truth');
  assertEquals(after.clocks, before.clocks, 'and the clocks are a function of it');
  assertEquals(after.status, 'playing');
  assertEquals(liveMatchIds(h), [matchId], 'and it is listed again');

  // A restart drops every socket, so the players reconnect. Their keys are what make
  // them the same people, and the game they rejoin is the one they left.
  const reconnected = [await alice.reconnect(h), await bob.reconnect(h)];
  assertEquals(
    new Set(reconnected.map((c) => c.userId)),
    new Set([alice.userId, bob.userId]),
  );

  const next = follower.pick(4);
  const toMove = reconnected.find((c) => c.userId === after.players[0])!;
  await toMove.send({ t: 'move', matchId, san: next });
  assertEquals(toMove.errors().length, 0, toMove.lastError());
  assertEquals(h.app.match(matchId)!.moves.length, 5);

  h.close();
});

Deno.test('time keeps running while the server is down', async () => {
  // Downtime is charged the way a closed laptop is: real time passed and no move
  // arrived. The clock is a function of the log, so this needs no special handling —
  // which is exactly why it is worth asserting.
  let h = new Harness();
  const [alice, bob] = await h.pair();
  const { matchId, players, follower } = await startMatch(h, alice, bob);

  for (let ply = 0; ply < 2; ply++) {
    const san = follower.pick(ply);
    await players[ply % 2].send({ t: 'move', matchId, san });
    follower.play(san);
  }

  h.app.close(); // the process dies here
  h.clock.advance(120_000);
  h = h.restart();

  const remainingNow = h.app.match(matchId)!.clocks[0];
  assertEquals(
    remainingNow,
    VARIANT.timeInitialMs,
    'the stored clock is as of the last move',
  );

  // But the deadline has moved 120 seconds closer, so a further 180 flags them.
  h.clock.advance(VARIANT.timeInitialMs - 120_000 + LAG_GRACE_MS + 1);
  assertEquals(h.app.match(matchId)!.status, 'timeout');

  h.close();
});

Deno.test('a match that flagged during downtime is settled at boot', async () => {
  let h = new Harness();
  const [alice, bob] = await h.pair();
  const { matchId, players, follower } = await startMatch(h, alice, bob);

  for (let ply = 0; ply < 2; ply++) {
    const san = follower.pick(ply);
    await players[ply % 2].send({ t: 'move', matchId, san });
    follower.play(san);
  }

  h.app.close();
  h.clock.advance(VARIANT.timeInitialMs * 3); // a long outage

  h = h.restart();
  // `restore` reports it, and the deadline fires as soon as the loop turns.
  h.clock.advance(0);

  const match = h.app.match(matchId)!;
  assertEquals(match.status, 'timeout');
  assertEquals(match.winner, 1);

  h.close();
});

Deno.test('a finished match is still readable afterwards', async () => {
  let h = new Harness();
  const [alice, bob] = await h.pair();
  const { matchId, players, follower } = await startMatch(h, alice, bob);

  const san = follower.pick(0);
  await players[0].send({ t: 'move', matchId, san });
  await players[1].send({ t: 'move', matchId, san: 'resign' });

  h = h.restart();
  const match = h.app.match(matchId)!;
  assertEquals(match.status, 'resignation');
  assertEquals(match.winner, 0);
  // The resignation is itself a move in the log. That is what lets the log alone
  // determine the result: replaying it reaches `resignation` without a stored flag.
  assertEquals(match.moves.map((m) => m.san), [san, 'resign']);

  h.close();
});

// --- eviction -------------------------------------------------------------

Deno.test('rooms nobody is watching are evicted; live matches are not', async () => {
  // The 2023 module map only ever grew: every match ever played stayed resident for the
  // life of the process.
  const h = new Harness();
  const [alice, bob] = await h.pair();
  // A long time control, so that advancing past the room TTL below is a test of
  // eviction and not an accidental test of the flag.
  const { matchId, players, follower } = await startMatch(h, alice, bob, {
    ...VARIANT,
    timeInitialMs: 4 * 60 * 60_000,
  });
  for (const client of players) {
    await client.send({ t: 'sub', ch: matchChannel(matchId) });
  }

  // Get both openings in promptly, so the abort timer is out of the picture.
  for (let ply = 0; ply < 2; ply++) {
    const san = follower.pick(ply);
    await players[ply % 2].send({ t: 'move', matchId, san });
    follower.play(san);
  }

  // Nobody watching, but the clock is running: it stays.
  for (const client of players) {
    await client.send({ t: 'unsub', ch: matchChannel(matchId) });
  }
  h.clock.advance(ROOM_TTL_MS * 2);
  assertEquals(h.app.sweep(), 0, 'a running match pins itself, watched or not');
  assertNotEquals(h.app.hub.peek(matchChannel(matchId)), undefined);

  for (const client of players) {
    await client.send({ t: 'sub', ch: matchChannel(matchId) });
  }
  await players[0].send({ t: 'move', matchId, san: 'resign' });
  assertEquals(h.app.match(matchId)!.status, 'resignation');

  // Finished, but still being read: it stays.
  h.clock.advance(ROOM_TTL_MS * 2);
  assertEquals(h.app.sweep(), 0);

  for (const client of players) client.close();
  h.clock.advance(ROOM_TTL_MS + 1);
  assertEquals(h.app.sweep() > 0, true, 'once nobody is looking it should go');
  assertEquals(h.app.hub.peek(matchChannel(matchId)), undefined);

  // And it comes back from the database on demand, unchanged.
  const reloaded = h.app.match(matchId)!;
  assertEquals(reloaded.status, 'resignation');
  assertEquals(reloaded.moves.length, 3);

  h.close();
});

Deno.test('the lobby is never evicted', async () => {
  const h = new Harness();
  const [alice] = await h.pair();
  await alice.send({ t: 'sub', ch: 'lobby' });
  alice.close();

  h.clock.advance(ROOM_TTL_MS * 10);
  h.app.sweep();
  assertNotEquals(h.app.hub.peek('lobby'), undefined);

  h.close();
});

Deno.test('leaving takes your challenges with you', async () => {
  const h = new Harness();
  const [alice, bob] = await h.pair();
  await bob.send({ t: 'sub', ch: 'lobby' });
  await alice.send({ t: 'challenge', variant: VARIANT });

  const lobbyOf = () => bob.view<LobbyState>('lobby', reduceLobby)!;
  assertEquals(lobbyOf().challenges.length, 1);

  alice.close();
  assertEquals(
    lobbyOf().challenges.length,
    0,
    'an offer to play cannot outlive the socket',
  );
  assertEquals(lobbyOf().users.includes(alice.userId), false);

  h.close();
});

Deno.test('a second socket keeps you in the lobby when the first closes', async () => {
  const h = new Harness();
  const [alice, bob] = await h.pair();
  await bob.send({ t: 'sub', ch: 'lobby' });
  const phone = await alice.reconnect();

  const lobbyOf = () => bob.view<LobbyState>('lobby', reduceLobby)!;
  assertEquals(lobbyOf().users.includes(alice.userId), true);

  alice.close();
  assertEquals(
    lobbyOf().users.includes(alice.userId),
    true,
    'still here on the other device',
  );

  phone.close();
  assertEquals(lobbyOf().users.includes(alice.userId), false);

  h.close();
});
