/**
 * @gok/bot — evaluation and search.
 *
 * Depends on `@gok/engine` and nothing else, so the bot plays by exactly the rules the
 * server enforces and the tutorial teaches. It runs in a Web Worker in the browser, which
 * is what makes an opponent free to provide and immune to the site being busy; the same
 * module can be driven from the server for a lobby bot without a line changing.
 *
 * A workspace member rather than part of `client/` for the reason the tutorial is one:
 * the interesting claims — that it finds a mate in one, that it does not hang pieces to a
 * capture one ply past its horizon, that it beats a random mover every time — are testable
 * claims, and they are only tested if the code lives somewhere `deno test` can reach.
 */

export * from './zobrist.ts';
export * from './eval.ts';
export * from './search.ts';
export * from './levels.ts';
export * from './player.ts';
