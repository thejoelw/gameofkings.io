/**
 * Print the oracle's legal moves for each named test position. Dev tool.
 *
 *   deno run --allow-read engine/tools/inspect.ts [name]
 *
 * Used to sanity-check hand-built positions against the oracle before their counts are
 * frozen into golden files. A golden that nobody ever read is just a record of whatever
 * the code did on the day it ran.
 */

import { getBoard } from '../board.ts';
import { legalMoves } from '../oracle/legacy_movegen.ts';
import { toLegacy } from '../oracle/driver.ts';
import { makePosition } from '../setup.ts';
import { moveKey } from '../perft.ts';
import { POSITIONS } from '../testing/positions.ts';

const only = Deno.args[0];

for (const { name, asserts, setup } of POSITIONS) {
  if (only && name !== only) continue;

  const position = makePosition(setup);
  const board = getBoard(setup.variant.radius);
  const moves = legalMoves(toLegacy(position));

  console.log(`\n=== ${name} ===`);
  console.log(asserts);
  console.log(
    `radius ${setup.variant.radius}, ` +
      `player ${setup.playerToMove} to move, ` +
      `spawns ${setup.spawnsAvailable.join('/')}, ` +
      `${Object.keys(setup.pieces).length} pieces`,
  );
  console.log(`${moves.length} legal moves:`);

  // Group by origin so the shape of each piece's options is readable.
  const byOrigin = new Map<string, string[]>();
  for (const m of moves) {
    const origin = m.type === 'movePiece' || m.type === 'spawnPiece'
      ? board.keyAt(m.fromIndex)
      : '(none)';
    const entry = byOrigin.get(origin) ?? [];
    entry.push(moveKey(setup.variant, m));
    byOrigin.set(origin, entry);
  }

  for (const [origin, list] of [...byOrigin].sort()) {
    const code = setup.pieces[origin] ?? '--';
    console.log(
      `  ${origin.padEnd(10)} ${code.padEnd(3)} ${list.length.toString().padStart(2)}`,
    );
    for (const k of list.sort()) console.log(`      ${k}`);
  }
}
