'use strict';

/**
 * One-Word Story: offline (in person). Players say their word in turn; the GM
 * types it in. When the story ends, the room picks the funniest out loud and
 * the GM crowns it.
 */
function create(ctx, saved) {
  // Required here, not at the top: ../oneWordStory requires this file while it is still loading.
  const online = require('../oneWordStory');
  const inner = online.create(ctx, saved);
  const currentId = () => inner.viewFor(null).currentId;

  return {
    ...inner,
    onAction(playerId, action) {
      if (!ctx.isHost(playerId)) throw new Error('The game master runs this game');
      switch (action.type) {
        case 'word': {
          const id = currentId();
          if (!id) throw new Error('No story in progress');
          return inner.onAction(id, action);
        }
        case 'pickWinner':
          inner.pickWinner(Number(action.story));
          return null;
        case 'theEnd':
        case 'newStory':
          return inner.onAction(playerId, action);
        default:
          throw new Error('Unknown action');
      }
    },
    advanceLabel() {
      const label = inner.advanceLabel();
      return label === 'Close voting' ? null : label;
    },
  };
}

module.exports = { create };
