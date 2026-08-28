/**
 * The bot, on its own thread.
 *
 * A search is a tight synchronous loop with no yield points in it — that is what makes it
 * fast — so running it on the main thread would freeze the board for as long as it thought.
 * Freezing the interface of a board game while its opponent decides is the one thing an
 * opponent must never do, and it is why this is a worker rather than a `setTimeout` and a
 * shallower search.
 *
 * The worker holds one thing between requests: the bot's transposition table, which is
 * worth about a ply of depth. The position is rebuilt from the log every time, so there is
 * nothing here that can drift out of step with the game on screen.
 */

import { Game } from '@gok/engine';
import { BotPlayer, gameHistory } from '@gok/bot';

import type { BotMessage, BotRequest } from './protocol.ts';

let player: BotPlayer | null = null;

const reply = (message: BotMessage): void => self.postMessage(message);

self.onmessage = (event: MessageEvent<BotRequest>) => {
  const request = event.data;

  try {
    if (!player || player.id !== request.level) {
      // A change of difficulty is a new opponent, so it starts from an empty table rather
      // than inheriting one filled at a depth it will not reach.
      player = new BotPlayer(request.level);
    }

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
