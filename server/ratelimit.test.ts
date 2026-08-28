import { assertEquals } from '@std/assert';

import { Bucket, Limiter, LIMITS } from './ratelimit.ts';

Deno.test('a bucket allows a burst up to its capacity and no further', () => {
  const bucket = new Bucket({ capacity: 3, perSecond: 1 }, 0);
  assertEquals([bucket.take(0), bucket.take(0), bucket.take(0), bucket.take(0)], [
    true,
    true,
    true,
    false,
  ]);
});

Deno.test('a bucket refills continuously, not in windows', () => {
  // Window-based limiters let a caller spend the whole budget at the end of one window
  // and again at the start of the next, doubling the intended rate.
  const bucket = new Bucket({ capacity: 2, perSecond: 2 }, 0);
  assertEquals(bucket.take(0), true);
  assertEquals(bucket.take(0), true);
  assertEquals(bucket.take(0), false);
  assertEquals(bucket.take(400), false, 'not quite half a token yet');
  assertEquals(bucket.take(500), true, 'one token back after 500ms at 2/s');
  assertEquals(bucket.take(500), false);
});

Deno.test('a bucket never banks more than its capacity', () => {
  const bucket = new Bucket({ capacity: 2, perSecond: 1 }, 0);
  const idle = 1_000_000;
  assertEquals([bucket.take(idle), bucket.take(idle), bucket.take(idle)], [
    true,
    true,
    false,
  ]);
});

Deno.test('limits are per class, so a time scramble cannot lock out chat', () => {
  const limiter = new Limiter();
  let now = 0;
  // Burn the whole move budget.
  while (limiter.allow('move', now)) now += 1;
  assertEquals(limiter.allow('move', now), false);
  assertEquals(limiter.allow('chat', now), true, 'a separate budget');
});

Deno.test('the auth budget is the strictest, because each attempt is expensive', () => {
  // Every login costs a ~60ms PBKDF2 derivation on the server's own event loop, so this
  // is the one limit that protects the process rather than the game.
  assertEquals(LIMITS.auth.capacity <= 5, true);
  assertEquals(LIMITS.auth.perSecond <= 0.1, true);

  const limiter = new Limiter();
  let allowed = 0;
  for (let i = 0; i < 100; i++) if (limiter.allow('auth', 0)) allowed++;
  assertEquals(allowed, LIMITS.auth.capacity);
});
