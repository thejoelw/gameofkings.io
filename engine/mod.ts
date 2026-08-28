/**
 * @gok/engine — the rules of Game of Kings.
 *
 * Zero dependencies and zero I/O, by design: the same code runs in the server, in the
 * browser, in the bot's Web Worker and in the test harness. See RULES.md for the
 * specification this implements, and the perft goldens for the proof that it does.
 *
 * Not exported here, deliberately:
 *
 *   - `oracle/`  the frozen 2023 implementation, used only to generate the goldens
 *   - `perft.ts` and `perft_fast.ts`, test and tooling utilities
 *   - `testing/` hand-built positions for the test suite
 */

// Geometry and topology.
export * from './types.ts';
export * from './hex.ts';
export * from './board.ts';

// Rules.
export * from './formations.ts';
export * from './position.ts';
export * from './movegen.ts';
export * from './game.ts';

// Explaining a position, for interfaces and the tutorial.
export * from './analysis.ts';

// Reading and writing positions and moves.
export * from './setup.ts';
export * from './notation.ts';
