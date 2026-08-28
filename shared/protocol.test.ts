/**
 * The boundary's job is to make a whole class of 2023 bug unrepresentable. These tests
 * assert that, rather than asserting that Zod works.
 */

import { assertEquals } from '@std/assert';

import { ChannelSchema, ClientMessageSchema, VariantSchema } from './protocol.ts';

const VARIANT = {
  radius: 4,
  formation: 'monarchy',
  spawnsAvailable: 12,
  timeInitialMs: 900_000,
  timeIncrementMs: 15_000,
  stakes: 1,
};

const accepts = (msg: unknown): boolean => ClientMessageSchema.safeParse(msg).success;

Deno.test('no client message can name a user', () => {
  // The single most important property in this file. In 2023 `extendChallenge` took
  // `challengerId` from the payload and `acceptChallenge` took `acceptorId`, so any
  // connection could act as any user. There is now no field to put it in, and strict
  // objects mean supplying one anyway is a parse error rather than a quiet no-op.
  assertEquals(accepts({ t: 'challenge', variant: VARIANT }), true);
  assertEquals(
    accepts({ t: 'challenge', variant: VARIANT, challengerId: 'victim' }),
    false,
  );

  assertEquals(accepts({ t: 'accept', id: 'abcd' }), true);
  assertEquals(accepts({ t: 'accept', id: 'abcd', acceptorId: 'victim' }), false);

  assertEquals(accepts({ t: 'move', matchId: 'abcd', san: 'f6-g6' }), true);
  assertEquals(
    accepts({ t: 'move', matchId: 'abcd', san: 'f6-g6', userId: 'victim' }),
    false,
  );

  assertEquals(accepts({ t: 'chat', matchId: 'abcd', text: 'hi' }), true);
  assertEquals(
    accepts({ t: 'chat', matchId: 'abcd', text: 'hi', userId: 'victim' }),
    false,
  );

  // And mechanically, across the whole union: the only ids a client may name are
  // *objects* — a match, a challenge. Never a person. This is what stops a new
  // dispatcher from quietly reintroducing the hole along with a new message type.
  const NAMEABLE = new Set(['id', 'matchId']);
  for (const option of ClientMessageSchema.options) {
    for (const key of Object.keys(option.shape)) {
      if (!/id$/i.test(key)) continue;
      assertEquals(
        NAMEABLE.has(key),
        true,
        `${option.shape.t.value} lets the client name a ${key}`,
      );
    }
  }
});

Deno.test('variants are bounded, not merely well typed', () => {
  // The 2023 codec checked that radius was a number. A challenge asking for a board of
  // radius 4000 would have been accepted and then built.
  assertEquals(VariantSchema.safeParse(VARIANT).success, true);
  assertEquals(VariantSchema.safeParse({ ...VARIANT, radius: 4000 }).success, false);
  assertEquals(VariantSchema.safeParse({ ...VARIANT, radius: 1 }).success, false);
  assertEquals(VariantSchema.safeParse({ ...VARIANT, radius: 4.5 }).success, false);
  assertEquals(
    VariantSchema.safeParse({ ...VARIANT, spawnsAvailable: 1e9 }).success,
    false,
  );
  assertEquals(VariantSchema.safeParse({ ...VARIANT, timeInitialMs: 1 }).success, false);
  assertEquals(
    VariantSchema.safeParse({ ...VARIANT, formation: 'tutorial' }).success,
    false,
  );
});

Deno.test('a formation must fit the board it is asked for', () => {
  // Triarchy needs radius 3. Accepting this would throw deep inside the engine at match
  // creation instead of being refused at the edge.
  assertEquals(
    VariantSchema.safeParse({ ...VARIANT, formation: 'triarchy', radius: 2 }).success,
    false,
  );
  assertEquals(
    VariantSchema.safeParse({ ...VARIANT, formation: 'triarchy', radius: 3 }).success,
    true,
  );
});

Deno.test('channel names are a closed set', () => {
  for (const ok of ['lobby', 'user-abcd', 'match-9f2c1a']) {
    assertEquals(ChannelSchema.safeParse(ok).success, true, ok);
  }
  // A subscription must not be usable to probe for arbitrary server state.
  for (
    const bad of [
      '',
      'admin',
      'user-',
      'match',
      '../lobby',
      'lobby ',
      'USER-abcd',
      'x'.repeat(200),
    ]
  ) {
    assertEquals(ChannelSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
});

Deno.test('usernames cannot be used to impersonate', () => {
  const ok = (u: string) => accepts({ t: 'setName', username: u });
  assertEquals(ok('Joel'), true);
  assertEquals(ok('Joel W'), true);
  assertEquals(ok('a_b-c1'), true);

  assertEquals(ok('a'), false, 'too short');
  assertEquals(ok('x'.repeat(25)), false, 'too long');
  assertEquals(ok('Joel  W'), false, 'runs of separators could pad a lookalike');
  assertEquals(ok('ab‮cd'), false, 'right-to-left override');
  assertEquals(ok('Joel​'), false, 'zero-width space');
  assertEquals(ok('Joel\nW'), false, 'embedded newline');
  assertEquals(ok(' Joel\n'), true, 'surrounding whitespace is trimmed, not rejected');
});

Deno.test('unknown message types are refused', () => {
  assertEquals(accepts({ t: 'resetPartial', matchId: 'abcd' }), false);
  assertEquals(accepts({ t: 'ping', at: 1 }), true);
  assertEquals(accepts('ping'), false);
  assertEquals(accepts(null), false);
});
