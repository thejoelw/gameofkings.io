/**
 * The bot, on its own thread.
 *
 * A search is a tight synchronous loop with no yield points in it — that is what makes it
 * fast — so running it on the main thread would freeze the board for as long as it thought.
 * Freezing the interface of a board game while its opponent decides is the one thing an
 * opponent must never do, and it is why this is a worker rather than a `setTimeout` and a
 * shallower search.
 *
 * The worker holds one thing between requests: each bot's transposition table, which is
 * worth about a ply of depth. The position is rebuilt from the log every time, so there is
 * nothing here that can drift out of step with the game on screen.
 */

import { Game } from '@gok/engine';
import { BotPlayer, gameHistory, type LevelId } from '@gok/bot';

import type { BotMessage, BotRequest } from './protocol.ts';

/**
 * One player per difficulty, kept for as long as the worker lives.
 *
 * A single player rebuilt whenever the level changed was fine while the only caller was a
 * human playing one opponent. Two bots facing each other at different levels alternate
 * every ply, and would have thrown the table away on every one of them.
 *
 * Two bots at the *same* level share a player, and its table with it. That is correct
 * rather than merely convenient: an entry says what a position is worth, the side to move
 * is part of the position's hash, and neither of those depends on which seat asked.
 */
const players = new Map<LevelId, BotPlayer>();

function playerFor(level: LevelId): BotPlayer {
  let player = players.get(level);
  if (!player) {
    player = new BotPlayer(level);
    players.set(level, player);
  }
  return player;
}

const reply = (message: BotMessage): void => self.postMessage(message);

self.onmessage = (event: MessageEvent<BotRequest>) => {
  const request = event.data;

  try {
    const player = playerFor(request.level);

    const game = new Game(request.variant);
    for (const move of request.moves) game.play(move);

    if (game.isOver) {
      throw new Error(`asked to move in a game that ended in ${game.status}`);
    }

    const result = player.choose(
      game.position,
      gameHistory(request.variant, game.log),
    );

    reply({
      id: request.id,
      move: result.move,
      score: result.score,
      depth: result.depth,
      nodes: result.nodes,
      elapsedMs: result.elapsedMs,
      mate: result.mate,
    });
  } catch (error) {
    // A worker that dies silently looks exactly like a bot that is still thinking, so
    // every failure comes back as a message the page can show.
    reply({
      id: request.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
