/**
 * Identifiers.
 *
 * All of them match the `[0-9a-z]{4,40}` shape the protocol accepts, so an id can be put
 * in a channel name or a URL without escaping.
 *
 * The 2023 build minted match ids with `Math.random().toString(36).slice(2)`, which is
 * not uniformly long, not unguessable, and was also used for connection uuids. Anything
 * a stranger could guess is a private match they could watch.
 */

import { toHex } from '@gok/shared';

const randomHex = (bytes: number): string =>
  toHex(crypto.getRandomValues(new Uint8Array(bytes)));

/** An opaque id for a match, a challenge or a chat line. 96 bits, unguessable. */
export const newId = (): string => randomHex(12);

/**
 * A user's id is derived from their public key, so the same key is the same account
 * everywhere with nothing to look up. Truncated to 128 bits, which is far beyond what a
 * collision would need and keeps the id short enough to read.
 */
export async function userIdFromKey(publicKey: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', publicKey as BufferSource);
  return toHex(new Uint8Array(digest).subarray(0, 16));
}
