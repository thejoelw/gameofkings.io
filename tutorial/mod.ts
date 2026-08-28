/**
 * @gok/tutorial — the tutorial script and the interpreter that runs it.
 *
 * Depends on `@gok/engine` and nothing else, so the same rules teach the game that play
 * it, and so the script can be checked by tests rather than by a person clicking through
 * it. It is a workspace member rather than part of `client/` for exactly that reason.
 */

export * from './steps.ts';
export * from './run.ts';
export * from './script.ts';
