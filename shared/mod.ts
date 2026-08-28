/**
 * @gok/shared — the contract between client and server.
 *
 * Zod schemas parse untrusted input into `@gok/engine` types at the boundary, so the
 * engine itself stays dependency-free, and the reducers here run identically on both
 * sides so the two cannot drift.
 */

export * from './base64.ts';
export * from './client.ts';
export * from './clock.ts';
export * from './identity.ts';
export * from './protocol.ts';
export * from './wire.ts';
export * from './rooms.ts';
