/**
 * The holes Phase 2 exists to close, each one a test.
 *
 * Every case here is something the 2023 server allowed. They go through the real
 * dispatcher, because the fixes live in the boundary and the routing rather than in any
 * single function that could be unit-tested in isolation.
 */

import { assertEquals, assertNotEquals } from '@std/assert';

import {
  Harness,
  liveMatchIds,
  openChallengeId,
  startMatch,
  VARIANT,
} from './testing.ts';

Deno.test('a socket can do nothing until it has identified', async () => {
  const h = new Harness();
  const client = await h.client();

  // Not a rejection of the *contents* — the packet never reaches a handler.
  await client.send({ t: 'challenge', variant: VARIANT });
  assertEquals(client.lastError(), 'unauthenticated');

  await client.send({ t: 'sub', ch: 'lobby' });
  assertEquals(client.lastError(), 'unauthenticated');

  await client.send({ t: 'move', matchId: 'abcdef', san: 'f6-g6' });
  assertEquals(client.lastError(), 'unauthenticated');

  h.close();
});

Deno.test('the same key is the same account, and a different key is not', async () => {
  const h = new Harness();
  const alice = await h.client();
  const id = await alice.identify();

  const laptop = await alice.reconnect();
  assertEquals(laptop.userId, id, 'the same key must reach the same account');

  const mallory = await h.client();
  assertNotEquals(await mallory.identify(), id);

  h.close();
});

Deno.test('a challenge is posted by whoever sent it, not by whoever it names', async () => {
  // 2023: `extendChallenge` passed the payload straight through, and the payload
  // carried `challengerId`. Anyone could post a challenge in anyone's name.
  const h = new Harness();
  const [alice, mallory] = await h.pair();

  await alice.send({ t: 'sub', ch: 'lobby' });
  await mallory.sendRaw({
    t: 'challenge',
    variant: VARIANT,
    challengerId: alice.userId,
  });

  // Rejected outright: there is no field for a challenger, so the packet is malformed.
  assertEquals(mallory.lastError(), 'protocol');

  // And the honest form of the same packet is attributed to the sender.
  await mallory.send({ t: 'challenge', variant: VARIANT });
  const posted = alice.received.find((m) =>
    m.t === 'ev' && (m.e as { ev: string }).ev === 'challenge'
  );
  assertEquals(
    (posted as { e: { challenge: { challengerId: string } } }).e.challenge.challengerId,
    mallory.userId,
  );

  h.close();
});

Deno.test('only the challenger may retract their challenge', async () => {
  const h = new Harness();
  const [alice, mallory] = await h.pair();

  await alice.send({ t: 'challenge', variant: VARIANT });
  const id = openChallengeId(h);

  await mallory.send({ t: 'unchallenge', id });
  assertEquals(mallory.lastError(), 'forbidden');

  await alice.send({ t: 'unchallenge', id });
  assertEquals(alice.errors().length, 0);

  h.close();
});

Deno.test('a match can only be joined by the person who accepted it', async () => {
  // 2023: `acceptChallenge` read `acceptorId` from the payload while ignoring the
  // connection, so a bystander could seat someone else in a game.
  const h = new Harness();
  const [alice, bob] = await h.pair();
  const mallory = await h.client();
  await mallory.identify();

  await alice.send({ t: 'challenge', variant: VARIANT });
  const id = openChallengeId(h);

  await mallory.sendRaw({ t: 'accept', id, acceptorId: bob.userId });
  assertEquals(mallory.lastError(), 'protocol');

  await bob.send({ t: 'accept', id });
  const match = h.app.match(liveMatchIds(h)[0])!;
  assertEquals(new Set(match.players), new Set([alice.userId, bob.userId]));
  assertEquals(match.players.includes(mallory.userId), false);

  h.close();
});

Deno.test('you cannot accept your own challenge', async () => {
  const h = new Harness();
  const [alice] = await h.pair();

  await alice.send({ t: 'challenge', variant: VARIANT });
  await alice.send({ t: 'accept', id: openChallengeId(h) });
  assertEquals(alice.lastError(), 'forbidden');

  h.close();
});

Deno.test('only the player to move may move, and only in their own match', async () => {
  const h = new Harness();
  const [alice, bob] = await h.pair();
  const mallory = await h.client();
  await mallory.identify();

  const { matchId, follower, players } = await startMatch(h, alice, bob);
  const san = follower.pick();

  // A spectator cannot move at all.
  await mallory.send({ t: 'move', matchId, san });
  assertEquals(mallory.lastError(), 'forbidden');

  // Neither can the player whose turn it is not.
  const [white, black] = players;
  await black.send({ t: 'move', matchId, san });
  assertEquals(black.lastError(), 'forbidden');

  // The player to move can.
  await white.send({ t: 'move', matchId, san });
  assertEquals(white.errors().length, 0);
  assertEquals(h.app.match(matchId)!.moves.length, 1);

  h.close();
});

Deno.test('an illegal move is refused without disturbing the game', async () => {
  const h = new Harness();
  const [alice, bob] = await h.pair();
  const { matchId, players } = await startMatch(h, alice, bob);
  const [white] = players;

  for (const san of ['a1-a2', 'not a move', 'f6xf6', '']) {
    await white.send({ t: 'move', matchId, san });
    assertEquals(white.lastError(), 'illegal', san);
  }
  assertEquals(h.app.match(matchId)!.moves.length, 0);

  h.close();
});

Deno.test('chat is for the players, and is attributed to the sender', async () => {
  // 2023 gated chat on `conn.getUserId() === tutorialUserId`, so the only account that
  // could ever chat was the tutorial bot.
  const h = new Harness();
  const [alice, bob] = await h.pair();
  const mallory = await h.client();
  await mallory.identify();

  const { matchId, players } = await startMatch(h, alice, bob);

  await mallory.send({ t: 'chat', matchId, text: 'hello' });
  assertEquals(mallory.lastError(), 'forbidden');

  await players[0].send({ t: 'chat', matchId, text: 'good luck' });
  const chat = h.app.match(matchId)!.chat;
  assertEquals(chat.length, 1);
  assertEquals(chat[0].userId, players[0].userId);
  assertEquals(chat[0].text, 'good luck');

  h.close();
});

Deno.test('a flood is cut off rather than served', async () => {
  const h = new Harness();
  const [alice, bob] = await h.pair();
  const { matchId, players } = await startMatch(h, alice, bob);
  const [white] = players;

  // Same instant, so no tokens refill.
  let refused = 0;
  for (let i = 0; i < 200; i++) {
    white.clear();
    await white.send({ t: 'move', matchId, san: 'f6-g6' });
    if (white.lastError() === 'rateLimit') refused++;
  }
  assertEquals(refused > 150, true, `only ${refused} of 200 were throttled`);

  h.close();
});

Deno.test('subscriptions cannot reach beyond the three known channels', async () => {
  const h = new Harness();
  const [alice] = await h.pair();

  for (const ch of ['admin', 'user-', '../lobby', 'match-']) {
    await alice.send({ t: 'sub', ch } as never);
    assertEquals(alice.lastError(), 'protocol', ch);
  }

  // Well-formed but nonexistent subjects are a miss, not a leak.
  await alice.send({ t: 'sub', ch: 'match-deadbeefdead' });
  assertEquals(alice.lastError(), 'notFound');

  h.close();
});

Deno.test('an oversized packet is dropped before it is parsed', async () => {
  const h = new Harness();
  const [alice] = await h.pair();
  await alice.sendRaw(
    JSON.stringify({ t: 'chat', matchId: 'a', text: 'x'.repeat(20_000) }),
  );
  assertEquals(alice.lastError(), 'protocol');
  h.close();
});

Deno.test('a wrong password and an unknown user are indistinguishable', async () => {
  const h = new Harness();
  const [alice, mallory] = await h.pair();
  await alice.send({ t: 'register', username: 'Alice', password: 'a-long-password' });
  assertEquals(alice.errors().length, 0);

  await mallory.send({ t: 'login', username: 'Alice', password: 'wrong-password' });
  const wrongPassword = mallory.lastError();

  await mallory.send({ t: 'login', username: 'Nobody', password: 'wrong-password' });
  const noSuchUser = mallory.lastError();

  assertEquals(wrongPassword, 'auth');
  assertEquals(noSuchUser, 'auth', 'the two failures must not be distinguishable');
  assertNotEquals(mallory.userId, alice.userId, 'a failed login must not rebind');

  h.close();
});

Deno.test('logging in moves this connection onto the account', async () => {
  const h = new Harness();
  const alice = await h.client();
  await alice.identify();
  await alice.send({ t: 'register', username: 'Alice', password: 'a-long-password' });
  const accountId = alice.userId;

  // A new device: a fresh key, so a fresh guest account, until the password proves it.
  const phone = await h.client();
  const guestId = await phone.identify();
  assertNotEquals(guestId, accountId);

  await phone.send({ t: 'login', username: 'alice', password: 'a-long-password' });
  assertEquals(phone.userId, accountId, 'the connection now acts as the account');

  // And the phone's key is remembered, so next time it needs no password.
  const again = await phone.reconnect();
  assertEquals(again.userId, accountId);

  h.close();
});

Deno.test('a name nobody else may take', async () => {
  const h = new Harness();
  const [alice, mallory] = await h.pair();

  await alice.send({ t: 'setName', username: 'Kasparov' });
  assertEquals(alice.errors().length, 0);

  await mallory.send({ t: 'setName', username: 'kasparov' });
  assertEquals(mallory.lastError(), 'taken', 'case must not open a loophole');

  h.close();
});

Deno.test('packets are handled in the order they arrived', async () => {
  // Handling is asynchronous — verifying a signature takes real time — but a socket
  // delivers frames faster than that. Without a per-connection queue, a packet sent
  // immediately after the handshake would be processed while the handshake was still
  // in flight and refused as unauthenticated.
  const h = new Harness();
  const client = await h.client();
  const handshake = await client.identifyFrame();

  // Deliberately *not* awaited in turn: both are handed over before either finishes.
  await Promise.all([
    client.queue(handshake),
    client.queue({ t: 'sub', ch: 'lobby' }),
  ]);

  assertEquals(client.errors(), [], 'the subscribe must not overtake the handshake');
  assertNotEquals(client.last('reset'), undefined, 'and must still have been served');

  // The same two packets without the queue show what it is protecting against.
  const naive = await h.client();
  const naiveHandshake = await naive.identifyFrame();
  await Promise.all([
    naive.sendRaw(naiveHandshake),
    naive.sendRaw({ t: 'sub', ch: 'lobby' }),
  ]);
  assertEquals(naive.lastError(), 'unauthenticated');

  h.close();
});
