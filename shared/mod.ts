/**
 * @gok/shared — the wire contract between client and server.
 *
 * Zod schemas parse untrusted input into `@gok/engine` types at the boundary, so the
 * engine itself stays dependency-free. Phase 2 fills this in: packet envelope, the
 * nonce-challenge handshake, module actions and the `seq`-based resync protocol.
 */

export const PROTOCOL_VERSION = 1;
