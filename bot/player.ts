/**
 * A bot that plays a series of moves, rather than one.
 *
 * The only state worth keeping between moves is the transposition table: most of what a
 * search learns about a position is still true one move later, and starting from an empty
 * table each time throws away roughly a ply of depth for nothing.
 *
 * Everything else — the position, the game's history — is passed in each time, because
 * the bot is not the owner of the game and a second copy of a game's state is exactly the
 * kind of thing that goes quietly out of date.
 */

import { type FastPosition, initialPosition, type Move, type Variant } from '@gok/engine';

import { DEFAULT_LEVEL, type Level, levelById, type LevelId } from './levels.ts';
import {
  repetitionHistory,
  search,
  type SearchResult,
  TranspositionTable,
} from './search.ts';

export class BotPlayer {
  private readonly table = new TranspositionTable();
  private level: Level;

  constructor(level: LevelId = DEFAULT_LEVEL) {
    this.level = levelById(level);
  }

  get id(): LevelId {
    return this.level.id;
  }

  /**
   * Change difficulty mid-game.
   *
   * The table survives it. Its entries are facts about positions — "this line wins a
   * pawn" — not opinions that depend on how long the bot was given to think, and the
   * depth stored with each one already says how much to trust it.
   */
  setLevel(level: LevelId): void {
    this.level = levelById(level);
  }

  /** Forget everything. Only needed when starting an unrelated game. */
  reset(): void {
    this.table.clear();
  }

  choose(
    pos: FastPosition,
    history?: ReadonlyMap<number, number>,
    now?: () => number,
  ): SearchResult {
    return search(pos, {
      budgetMs: this.level.budgetMs,
      maxDepth: this.level.maxDepth,
      noise: this.level.noise,
      history,
      table: this.table,
      now,
    });
  }
}

/**
 * The positions a game has already visited, for repetition scoring.
 *
 * A convenience over `repetitionHistory` for the ordinary case of a game played from the
 * variant's opening position — which is every game the client starts.
 */
export const gameHistory = (
  variant: Variant,
  moves: readonly Move[],
): Map<number, number> => repetitionHistory(initialPosition(variant), moves);
