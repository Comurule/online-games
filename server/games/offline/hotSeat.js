'use strict';

/**
 * Hot Seat: offline (in person). Questions are asked out loud. The GM starts
 * each seat, records when the player takes a challenge (or forces one) and
 * when it's done. Askers' phones still show question ideas.
 */
function create(ctx, saved) {
  // Required here, not at the top: ../hotSeat requires this file while it is still loading.
  const online = require('../hotSeat');
  const inner = online.create(ctx, saved);
  const seatedId = () => inner.viewFor(null).seatedId;

  return {
    ...inner,
    onAction(playerId, action) {
      if (action.type === 'newQuestion') return inner.onAction(playerId, action);
      if (!ctx.isHost(playerId)) throw new Error('The game master runs this game');
      switch (action.type) {
        case 'challenge': {
          // The player chose a challenge instead of answering.
          const id = seatedId();
          if (!id) throw new Error('Nobody is in the seat');
          return inner.onAction(id, action);
        }
        case 'startSeat':
        case 'forceChallenge':
        case 'challengeDone':
          return inner.onAction(playerId, action);
        default:
          throw new Error('Unknown action');
      }
    },
  };
}

module.exports = { create };
