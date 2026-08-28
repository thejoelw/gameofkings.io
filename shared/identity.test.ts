/**
 * The identity a browser keeps in `localStorage`. If restoring it produced a different
 * key, a returning player would silently become a new guest and lose their account —
 * with no error anywhere to say so.
 */

import { assertEquals, assertNotEquals } from '@std/assert';

import {
  authMessage,
  createIdentity,
  exportIdentity,
  identifyWith,
  importIdentity,
  signChallenge,
} from './identity.ts';
import { fromBase64Url } from './base64.ts';

Deno.test('an identity survives being stored and restored', async () => {
  const original = await createIdentity();
  const stored = await exportIdentity(original);
  const restored = await importIdentity(stored);

  assertEquals(
    restored?.publicKey,
    original.publicKey,
    'the same key, or a lost account',
  );

  // And it must still be able to sign: the public key matching is not enough on its own.
  const signature = await signChallenge(restored!, 'a-nonce');
  const key = await crypto.subtle.importKey(
    'raw',
    fromBase64Url(original.publicKey)! as BufferSource,
    { name: 'Ed25519' },
    true,
    ['verify'],
  );
  assertEquals(
    await crypto.subtle.verify(
      { name: 'Ed25519' },
      key,
      fromBase64Url(signature)! as BufferSource,
      authMessage('a-nonce', original.publicKey) as BufferSource,
    ),
    true,
  );
});

Deno.test('two identities are different', async () => {
  const a = await createIdentity();
  const b = await createIdentity();
  assertNotEquals(a.publicKey, b.publicKey);
});

Deno.test('a corrupt stored identity is discarded, not thrown over', async () => {
  // The realistic failure: a half-written or hand-edited localStorage entry. The client
  // has to be able to fall back to a new guest rather than crash on load.
  for (const bad of ['', 'not base64!!', 'AAAA', 'x'.repeat(200)]) {
    assertEquals(await importIdentity(bad), undefined, JSON.stringify(bad));
  }
});

Deno.test('the identify packet is shaped the way the protocol expects', async () => {
  const identity = await createIdentity();
  const packet = await identifyWith(identity, 'nonce-from-the-server');
  assertEquals(packet.t, 'identify');
  assertEquals(fromBase64Url(packet.publicKey)?.length, 32);
  assertEquals(fromBase64Url(packet.signature)?.length, 64);
});
