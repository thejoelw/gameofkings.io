/**
 * Identity.
 *
 * The 2023 handshake was one frame: a public key, plus a signature over the *hash of
 * that same public key*. Nothing in it varied, so recording one frame off the wire and
 * replaying it was enough to become that user forever. The code said
 * `// TODO: Prevent replay attacks`.
 *
 * Here the server speaks first with a nonce it generated, and the client signs that. The
 * nonce is 256 bits from the CSPRNG, valid on one connection only, consumed on first use
 * and expiring on a timer, so a recorded handshake authenticates nothing the second time
 * it is played.
 *
 * Ed25519 through WebCrypto, which Deno and every current browser implement natively —
 * so unlike the vendored secp256k1 of the old build, there is no cryptography in this
 * repository at all.
 */

import { authMessage, fromBase64Url, toBase64Url } from '@gok/shared';

/** A nonce this old is refused even if never used. */
export const NONCE_TTL_MS = 2 * 60_000;

const ED25519 = { name: 'Ed25519' } as const;
const encoder = new TextEncoder();

export interface Challenge {
  readonly nonce: string;
  readonly issuedAt: number;
}

export const newChallenge = (now = Date.now()): Challenge => ({
  nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
  issuedAt: now,
});

/**
 * Verify an `identify` frame. Returns the raw public key on success and `undefined` on
 * every failure — a caller cannot accidentally treat "expired" or "malformed" as a pass.
 */
export async function verifyIdentity(
  challenge: Challenge,
  publicKey: string,
  signature: string,
  now = Date.now(),
): Promise<Uint8Array | undefined> {
  if (now - challenge.issuedAt > NONCE_TTL_MS) return undefined;

  const keyBytes = fromBase64Url(publicKey);
  const sigBytes = fromBase64Url(signature);
  if (keyBytes?.length !== 32 || sigBytes?.length !== 64) return undefined;

  try {
    const key = await crypto.subtle.importKey(
      'raw',
      keyBytes as BufferSource,
      ED25519,
      false,
      ['verify'],
    );
    const ok = await crypto.subtle.verify(
      ED25519,
      key,
      sigBytes as BufferSource,
      authMessage(challenge.nonce, publicKey) as BufferSource,
    );
    return ok ? keyBytes : undefined;
  } catch {
    // An unimportable key is a failed handshake, not a server error.
    return undefined;
  }
}

// --- passwords ------------------------------------------------------------

/**
 * PBKDF2-HMAC-SHA256. Not the strongest choice available in the abstract, but it is the
 * strongest available *through WebCrypto*, and a password here only ever guards the
 * ability to move a guest account to a second device.
 *
 * OWASP's current floor for PBKDF2-SHA256. Stored in the hash string so it can be raised
 * later without invalidating existing accounts.
 */
export const PBKDF2_ITERATIONS = 210_000;

const SALT_BYTES = 16;
const KEY_BITS = 256;

async function derive(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const material = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password.normalize('NFKC')) as BufferSource,
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: 'SHA-256' },
    material,
    KEY_BITS,
  );
  return new Uint8Array(bits);
}

/** `pbkdf2$sha256$<iterations>$<salt>$<hash>`, all base64url. */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const hash = await derive(password, salt, PBKDF2_ITERATIONS);
  return [
    'pbkdf2',
    'sha256',
    PBKDF2_ITERATIONS,
    toBase64Url(salt),
    toBase64Url(hash),
  ].join('$');
}

/** Constant-time: a mismatch must not be distinguishable from where it mismatched. */
function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, hashName, iterations, salt, expected] = stored.split('$');
  if (scheme !== 'pbkdf2' || hashName !== 'sha256') return false;

  const saltBytes = fromBase64Url(salt ?? '');
  const expectedBytes = fromBase64Url(expected ?? '');
  const rounds = Number(iterations);
  if (!saltBytes || !expectedBytes || !Number.isInteger(rounds) || rounds < 1) {
    return false;
  }

  return equalBytes(await derive(password, saltBytes, rounds), expectedBytes);
}
