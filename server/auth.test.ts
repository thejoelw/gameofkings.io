/**
 * The handshake's job is to make the 2023 replay attack impossible. That is the test
 * that matters here; the rest guard the edges around it.
 */

import { assertEquals, assertNotEquals } from '@std/assert';

import { createIdentity, signChallenge, toBase64Url } from '@gok/shared';
import {
  hashPassword,
  newChallenge,
  NONCE_TTL_MS,
  verifyIdentity,
  verifyPassword,
} from './auth.ts';

/**
 * A client, built from the same helpers the browser will use. The point of these tests
 * is that the two halves of the handshake agree, so exercising the real signer against
 * the real verifier is the whole exercise — a reimplementation here could agree with
 * itself while both sides disagreed in production.
 */
async function makeClient() {
  const identity = await createIdentity();
  return {
    publicKey: identity.publicKey,
    sign: (nonce: string) => signChallenge(identity, nonce),
  };
}

Deno.test('a valid handshake identifies the signer', async () => {
  const client = await makeClient();
  const challenge = newChallenge();
  const key = await verifyIdentity(
    challenge,
    client.publicKey,
    await client.sign(challenge.nonce),
  );
  assertEquals(key?.length, 32);
});

Deno.test('a recorded handshake cannot be replayed on another connection', async () => {
  // The 2023 hole, directly. Its identify frame was a signature over a *constant* — the
  // hash of the public key — so this exact test would have passed for an attacker.
  const client = await makeClient();

  const first = newChallenge();
  const signature = await client.sign(first.nonce);
  assertNotEquals(await verifyIdentity(first, client.publicKey, signature), undefined);

  // A second connection gets its own nonce. The captured signature is worthless there.
  const second = newChallenge();
  assertNotEquals(first.nonce, second.nonce, 'nonces must not repeat');
  assertEquals(
    await verifyIdentity(second, client.publicKey, signature),
    undefined,
    'a captured signature must not authenticate a new connection',
  );
});

Deno.test('a signature cannot be presented under a different public key', async () => {
  // The public key is inside the signed message, so a signature harvested from one
  // account cannot be paired with an attacker's key to claim it.
  const victim = await makeClient();
  const attacker = await makeClient();
  const challenge = newChallenge();
  const signature = await victim.sign(challenge.nonce);

  assertEquals(await verifyIdentity(challenge, attacker.publicKey, signature), undefined);
});

Deno.test('a stale nonce is refused', async () => {
  const client = await makeClient();
  const issued = Date.now() - NONCE_TTL_MS - 1;
  const challenge = { ...newChallenge(), issuedAt: issued };
  const signature = await client.sign(challenge.nonce);
  assertEquals(await verifyIdentity(challenge, client.publicKey, signature), undefined);
});

Deno.test('malformed handshakes fail closed', async () => {
  const client = await makeClient();
  const challenge = newChallenge();
  const good = await client.sign(challenge.nonce);

  const cases: Array<[string, string, string]> = [
    ['empty key', '', good],
    ['empty signature', client.publicKey, ''],
    ['truncated key', client.publicKey.slice(0, 20), good],
    ['not base64url', 'not!valid!base64', good],
    ['signature of the wrong length', client.publicKey, good.slice(0, 40)],
    ['a key that is not a point', toBase64Url(new Uint8Array(32).fill(0xff)), good],
  ];

  for (const [label, publicKey, signature] of cases) {
    assertEquals(await verifyIdentity(challenge, publicKey, signature), undefined, label);
  }
});

Deno.test('passwords round-trip and reject', async () => {
  const stored = await hashPassword('correct horse battery staple');
  assertEquals(await verifyPassword('correct horse battery staple', stored), true);
  assertEquals(await verifyPassword('Correct horse battery staple', stored), false);
  assertEquals(await verifyPassword('', stored), false);
});

Deno.test('the same password hashes differently every time', async () => {
  // Salted: two accounts with the same password must not be visibly the same account.
  assertNotEquals(
    await hashPassword('hunter2hunter2'),
    await hashPassword('hunter2hunter2'),
  );
});

Deno.test('a corrupt stored hash fails rather than throws', async () => {
  for (
    const bad of [
      '',
      'garbage',
      'pbkdf2$sha256$$$',
      'bcrypt$x$1$a$b',
      'pbkdf2$sha256$0$a$b',
    ]
  ) {
    assertEquals(await verifyPassword('anything', bad), false, JSON.stringify(bad));
  }
});
