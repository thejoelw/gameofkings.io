/**
 * Which origins may open a socket.
 *
 * Irrelevant while one host serves both the client and the server — a page can always
 * talk to the origin it came from. It starts to matter the moment the two are split, as
 * they are when the client is hosted on a static CDN and the server is not: without a
 * list, the server answers a socket from any page on the internet.
 *
 * Be clear about what this is worth. Identity here is a key pair in the origin's own
 * `localStorage`, which no other origin can read, so another site cannot act as one of
 * your users — it can only mint its own guest. What the list actually prevents is someone
 * else's page quietly using your server as its backend. A non-browser client can leave
 * the header off entirely and is allowed through on purpose, because it could equally
 * well send any origin it liked; treating this as a security boundary rather than a
 * courtesy to browsers would be believing something untrue.
 */

/** Unset means "allow anything", which is correct for a single-origin deployment. */
export function parseOrigins(raw: string | undefined): readonly string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
    .map(normalise);
}

/**
 * Compare origins, not strings.
 *
 * `https://example.com` and `https://example.com/` are the same origin and people write
 * both. A value that is not a URL at all is kept as-is so that a typo fails to match
 * loudly rather than being silently rewritten into something that does.
 */
function normalise(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return value;
  }
}

/**
 * Whether a request may open a socket.
 *
 * A *missing* `Origin` is allowed: it is not a browser, and browsers are the only thing
 * this can speak to. The literal string `null` is a different case — that is a browser
 * with an opaque origin, a sandboxed iframe or a `file://` page, and it is exactly what
 * an unlisted site would present. It falls through and is refused.
 */
export function originAllowed(
  origin: string | null,
  allowed: readonly string[],
): boolean {
  if (allowed.length === 0) return true;
  if (origin === null) return true;
  return allowed.includes(normalise(origin));
}
