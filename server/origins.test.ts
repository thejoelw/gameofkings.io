/**
 * The origin allowlist exists because the client and the server can now live on different
 * hosts. Its two failure modes are opposite and both bad: refusing the real client, which
 * takes the site down, and admitting anything, which is the state it is meant to end.
 *
 * The properties worth pinning are that an unset list is permissive — so the existing
 * single-origin deployment cannot be broken by a release that adds this — and that a
 * configured list compares *origins* rather than strings, because people write the same
 * origin several ways.
 */

import { assertEquals } from '@std/assert';

import { originAllowed, parseOrigins } from './origins.ts';

Deno.test('an unset list allows everything, so nothing existing breaks', () => {
  // The single-origin Caddy deployment sets nothing and must keep working.
  const none = parseOrigins(undefined);
  assertEquals(none.length, 0);
  assertEquals(originAllowed('https://anywhere.example', none), true);
  assertEquals(originAllowed(null, none), true);
  assertEquals(originAllowed('null', none), true);

  assertEquals(parseOrigins('').length, 0);
  assertEquals(parseOrigins('  ,  ,').length, 0);
});

Deno.test('a configured list admits its own origins and refuses the rest', () => {
  const allowed = parseOrigins('https://gameofkings.io, https://www.gameofkings.io');

  assertEquals(originAllowed('https://gameofkings.io', allowed), true);
  assertEquals(originAllowed('https://www.gameofkings.io', allowed), true);

  assertEquals(originAllowed('https://gameofkings.io.evil.example', allowed), false);
  assertEquals(originAllowed('http://gameofkings.io', allowed), false, 'scheme matters');
  assertEquals(originAllowed('https://gameofkings.io:8443', allowed), false, 'port too');
});

Deno.test('origins are compared as origins, not as the strings someone typed', () => {
  // Every one of these is the same origin, and all three get written in config files.
  for (
    const written of [
      'https://gameofkings.io',
      'https://gameofkings.io/',
      'https://gameofkings.io/some/path',
    ]
  ) {
    const allowed = parseOrigins(written);
    assertEquals(allowed, ['https://gameofkings.io'], written);
    assertEquals(originAllowed('https://gameofkings.io/', allowed), true, written);
  }
});

Deno.test('a value that is not a URL fails to match rather than matching loosely', () => {
  // A typo in a deploy variable should take the site down visibly, not open it quietly.
  const allowed = parseOrigins('gameofkings.io');
  assertEquals(allowed, ['gameofkings.io'], 'kept verbatim, not rewritten');
  assertEquals(originAllowed('https://gameofkings.io', allowed), false);
});

Deno.test('a missing Origin is allowed and an opaque one is not', () => {
  const allowed = parseOrigins('https://gameofkings.io');

  // No header at all: not a browser. It could send any origin it liked, so refusing it
  // would buy nothing — see the note in origins.ts.
  assertEquals(originAllowed(null, allowed), true);

  // The literal string is a browser with an opaque origin — a sandboxed frame or a
  // file:// page — which is exactly what an unlisted site would present.
  assertEquals(originAllowed('null', allowed), false);
});
