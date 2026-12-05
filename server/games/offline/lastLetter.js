'use strict';

/**
 * Last Letter, First Word: offline (in person). Players say their word out
 * loud; the GM types it in for whoever's turn it is. The same checks run
 * (letter, repeats, dictionary). The GM can also knock the player out.
 */
function create(ctx, saved) {
  // Required here, not at the top: ../lastLetter requires this file while it is still loading.
  const online = require('../lastLetter');
  const inner = online.create(ctx, saved);
  const currentId = () => inner.viewFor(null).currentId;

  return {
    ...inner,
    onAction(playerId, action) {
      if (!ctx.isHost(playerId)) throw new Error('The game master runs this game');
      switch (action.type) {
        case 'word': {
          const id = currentId();
          if (!id) throw new Error('The game is over');
          return inner.onAction(id, action);
        }
        case 'out':
          if (!currentId()) throw new Error('The game is over');
          ctx.timer.reset();
          inner.onTimeout();
          return null;
        case 'rejectLast':
          return inner.onAction(playerId, action);
        default:
          throw new Error('Unknown action');
      }
    },
  };
}

module.exports = { create };
