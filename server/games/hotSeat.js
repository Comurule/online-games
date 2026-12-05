'use strict';

const { shuffle } = require('./base');

/**
 * Hot Seat
 * One player sits in the hot seat while everyone fires questions at them.
 * Answer honestly or take a challenge. The seat timer pauses while a
 * challenge is running.
 */

const settingsSchema = {
  seatSeconds: { type: 'timer', label: 'Time in the seat', default: 60, min: 15, max: 300, step: 15 },
  challengeSeconds: { type: 'timer', label: 'Challenge time', default: 30, min: 10, max: 120, step: 5 },
  rounds: { type: 'number', label: 'Turns in the seat per player', default: 1, min: 1, max: 5, step: 1 },
};

function create(ctx, saved) {
  const questions = ctx.deck('hotSeatQuestions', ctx.data.hotSeatQuestions);
  const challenges = ctx.deck('challenges', ctx.data.challenges);
  const base = shuffle(ctx.playerIds.slice());
  const s = saved || {
    phase: 'ready', // ready | seat | challenge | over
    queue: Array.from({ length: ctx.settings().rounds }, () => base).flat(),
    pos: 0,
    challenge: null,
    seatRemainingMs: null, // seat time left, saved while a challenge runs
    taken: {}, // playerId -> challenges taken
    suggestion: {}, // playerId -> question idea
  };

  const seated = () => s.queue[s.pos];

  function startSeat() {
    s.phase = 'seat';
    s.challenge = null;
    ctx.timer.start(ctx.settings().seatSeconds, 'seat');
  }

  function endSeat() {
    ctx.timer.reset();
    s.lastSeat = { id: seated(), pos: s.pos };
    s.challenge = null;
    s.pos++;
    while (s.pos < s.queue.length && !ctx.inRoom(s.queue[s.pos])) s.pos++;
    s.phase = s.pos >= s.queue.length ? 'over' : 'ready';
  }

  function takeChallenge(forcedByGm) {
    s.forced = !!forcedByGm;
    s.challengeCount = (s.challengeCount || 0) + 1;
    s.seatRemainingMs = ctx.timer.remainingMs(); // null when the seat timer is Off
    s.challenge = challenges.draw() || 'Do your best impression of someone in this room.';
    s.taken[seated()] = (s.taken[seated()] || 0) + 1;
    s.phase = 'challenge';
    ctx.timer.start(ctx.settings().challengeSeconds, 'challenge');
  }

  function endChallenge() {
    ctx.timer.reset();
    s.phase = 'seat';
    s.challenge = null;
    const ms = s.seatRemainingMs;
    ctx.timer.start(ms === null ? null : Math.max(ms, 1000) / 1000, 'seat');
  }

  return {
    state: s,

    onExpire(label) {
      if (label === 'seat' && s.phase === 'seat') endSeat();
      else if (label === 'challenge' && s.phase === 'challenge') endChallenge();
    },

    start() {
      for (const id of ctx.playerIds) s.suggestion[id] = questions.draw();
    },

    onAction(playerId, action) {
      switch (action.type) {
        case 'startSeat':
          if (s.phase !== 'ready') throw new Error('Someone is already in the seat');
          if (playerId !== seated() && !ctx.isHost(playerId)) throw new Error('Waiting for the game master');
          startSeat();
          return null;
        case 'challenge':
          if (s.phase !== 'seat') throw new Error('Not right now');
          if (playerId !== seated()) throw new Error('Only the person in the hot seat can take a challenge');
          takeChallenge(false);
          return null;
        case 'forceChallenge':
          if (s.phase !== 'seat') throw new Error('Not right now');
          if (!ctx.isHost(playerId)) throw new Error('Only the game master can force a challenge');
          takeChallenge(true);
          return null;
        case 'challengeDone':
          if (s.phase !== 'challenge') throw new Error('No challenge running');
          if (playerId !== seated() && !ctx.isHost(playerId)) throw new Error('Only the hot seat or game master');
          endChallenge();
          return null;
        case 'newQuestion':
          if (ctx.isHost(playerId)) return null;
          s.suggestion[playerId] = questions.draw();
          return null;
        default:
          throw new Error('Unknown action');
      }
    },

    onTimeout() {
      if (s.phase === 'ready') startSeat();
      else if (s.phase === 'seat') endSeat();
      else if (s.phase === 'challenge') endChallenge();
    },

    onPlayerLeft(id) {
      if (s.phase !== 'over' && seated() === id) {
        ctx.timer.reset();
        s.pos++;
        while (s.pos < s.queue.length && !ctx.inRoom(s.queue[s.pos])) s.pos++;
        s.phase = s.pos >= s.queue.length ? 'over' : 'ready';
      }
    },

    suggestions() {
      const out = [];
      if (s.phase === 'seat' && s.challengeCount && !s.challenge) {
        out.push({ id: `hs-ch-${s.challengeCount}`, label: `+1 to ${ctx.name(seated())} for doing the challenge`, awards: { [seated()]: 1 } });
      }
      if ((s.phase === 'ready' || s.phase === 'over') && s.lastSeat) {
        out.push({ id: `hs-seat-${s.lastSeat.pos}`, label: `+1 to ${ctx.name(s.lastSeat.id)} for surviving the seat`, awards: { [s.lastSeat.id]: 1 } });
      }
      return out;
    },

    advanceLabel() {
      if (s.phase === 'ready') return `Put ${ctx.name(seated())} in the seat`;
      if (s.phase === 'seat') return 'End this seat';
      if (s.phase === 'challenge') return 'End challenge';
      return null;
    },

    viewFor(playerId) {
      const inSeat = s.phase !== 'over' && seated() === playerId;
      const upNext = s.queue.slice(s.pos + 1).filter((id) => ctx.inRoom(id));
      return {
        phase: s.phase,
        seatedId: s.phase !== 'over' ? seated() : null,
        seatedName: s.phase !== 'over' ? ctx.name(seated()) : null,
        inSeat,
        challenge: s.challenge,
        forced: s.phase === 'challenge' && s.forced,
        isGm: ctx.isHost(playerId),
        suggestion: inSeat || ctx.isHost(playerId) ? null : s.suggestion[playerId] || null,
        nextName: upNext.length ? ctx.name(upNext[0]) : null,
        progress: { done: Math.min(s.pos, s.queue.length), total: s.queue.length },
        taken: Object.entries(s.taken).map(([id, n]) => ({ name: ctx.name(id), n })),
      };
    },
  };
}

module.exports = {
  id: 'hotSeat',
  name: 'Hot Seat',
  emoji: '🔥',
  tagline: 'Rapid-fire questions. Answer honestly… or take a challenge.',
  howTo: [
    'One player sits in the hot seat while everyone else fires questions at them.',
    'Need ideas? Your screen suggests questions. Tap for a new one.',
    'The hot seat must answer honestly, or tap “Take a challenge”. The seat timer pauses while they do it.',
    'The game master is the umpire: dodge a question and they can force a challenge on you. They give the points.',
  ],
  minPlayers: 2,
  settingsSchema,
  create,
  createOffline: require('./offline/hotSeat').create,
  offlinePlayerActions: ['newQuestion'],
  offlineHowTo: [
    'Ask the player in the hot seat anything, out loud. Your phone suggests questions.',
    'They answer honestly or take a challenge. The game master records it, or forces one if they dodge.',
  ],
};
