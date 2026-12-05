'use strict';

const { shuffle, tally } = require('./base');

/**
 * One-Word Story
 * The group builds a story one word per turn. When it ends you can write
 * another; once there are two or more, everyone votes for the funniest.
 */

const settingsSchema = {
  wordSeconds: { type: 'timer', label: 'Time per word', default: 8, min: 3, max: 30, step: 1 },
  voteSeconds: { type: 'timer', label: 'Voting time', default: 30, min: 10, max: 120, step: 5, mode: 'online' },
  maxWords: { type: 'number', label: 'Words per story', default: 40, min: 10, max: 200, step: 5 },
};

const WORD_RE = /^\S{1,30}$/;

function create(ctx, saved) {
  const s = saved || {
    phase: 'writing', // writing | ended | voting | results
    order: shuffle(ctx.playerIds.slice()),
    turn: 0,
    starter: 0,
    words: [], // { word, by }
    stories: [], // { text, words: [...], authors: [...] }
    votes: {}, // voterId -> story index
    result: null, // { winners: [index], counts }
  };

  const current = () => s.order[s.turn];

  function startTurn() {
    ctx.timer.start(ctx.settings().wordSeconds, 'word');
  }

  function nextTurn() {
    s.turn = (s.turn + 1) % s.order.length;
  }

  function passTurn() {
    // Ran out of time: skip this player, the story keeps going.
    nextTurn();
    startTurn();
  }

  function endStory() {
    ctx.timer.reset();
    if (s.words.length > 0) {
      const authors = [...new Set(s.words.map((w) => w.by))];
      s.stories.push({ text: s.words.map((w) => w.word).join(' '), authors });
    }
    s.phase = 'ended';
  }

  function newStory() {
    s.words = [];
    s.starter = (s.starter + 1) % s.order.length;
    s.turn = s.starter;
    s.phase = 'writing';
    startTurn();
  }

  function openVoting() {
    s.votes = {};
    s.phase = 'voting';
    ctx.timer.start(ctx.settings().voteSeconds, 'vote');
  }

  function closeVoting() {
    ctx.timer.reset();
    const { counts, top } = tally(s.votes);
    const winners = top.map(Number);
    s.result = { winners, counts };
    s.votingRound = (s.votingRound || 0) + 1;
    s.phase = 'results';
  }

  function voters() {
    return s.order.filter((id) => ctx.inRoom(id));
  }

  return {
    state: s,

    onExpire(label) {
      if (label === 'word' && s.phase === 'writing') passTurn();
      else if (label === 'vote' && s.phase === 'voting') closeVoting();
    },

    start() {
      startTurn();
    },

    onAction(playerId, action) {
      switch (action.type) {
        case 'word': {
          if (s.phase !== 'writing') throw new Error('Not writing right now');
          if (playerId !== current()) throw new Error("It's not your turn");
          const word = String(action.word || '').trim();
          if (!WORD_RE.test(word)) return { rejected: 'Exactly one word (no spaces)' };
          s.words.push({ word, by: playerId });
          if (s.words.length >= ctx.settings().maxWords) {
            endStory();
            return null;
          }
          nextTurn();
          startTurn();
          return null;
        }
        case 'theEnd':
          if (!ctx.isHost(playerId)) throw new Error('Only the game master can end the story');
          if (s.phase !== 'writing') throw new Error('No story in progress');
          endStory();
          return null;
        case 'newStory':
          if (!ctx.isHost(playerId)) throw new Error('Only the game master can start a story');
          if (s.phase !== 'ended' && s.phase !== 'results') throw new Error('Finish this story first');
          newStory();
          return null;
        case 'openVoting':
          if (!ctx.isHost(playerId)) throw new Error('Only the game master can open voting');
          if (s.phase !== 'ended') throw new Error('End the story first');
          if (s.stories.length < 2) throw new Error('Write at least 2 stories to vote');
          openVoting();
          return null;
        case 'vote': {
          if (s.phase !== 'voting') throw new Error('Voting is closed');
          if (!s.order.includes(playerId)) throw new Error('Only players can vote');
          const i = Number(action.story);
          if (!Number.isInteger(i) || !s.stories[i]) throw new Error('Pick a story');
          s.votes[playerId] = i;
          if (voters().every((id) => s.votes[id] !== undefined)) closeVoting();
          return null;
        }
        default:
          throw new Error('Unknown action');
      }
    },

    /** Offline mode: the GM picks the funniest story after the room decides out loud. */
    pickWinner(i) {
      if (s.phase !== 'ended' && s.phase !== 'results') throw new Error('End the story first');
      if (!Number.isInteger(i) || !s.stories[i]) throw new Error('Pick a story');
      ctx.timer.reset();
      s.result = { winners: [i], counts: {} };
      s.votingRound = (s.votingRound || 0) + 1;
      s.phase = 'results';
    },

    onTimeout() {
      if (s.phase === 'writing') passTurn();
      else if (s.phase === 'voting') closeVoting();
    },

    onPlayerLeft(id) {
      const wasCurrent = s.phase === 'writing' && current() === id;
      const idx = s.order.indexOf(id);
      if (idx === -1) return;
      s.order.splice(idx, 1);
      if (s.order.length === 0) return endStory();
      if (idx < s.turn) s.turn--;
      s.turn %= s.order.length;
      s.starter %= s.order.length;
      if (wasCurrent) startTurn();
    },

    suggestions() {
      const out = [];
      if (s.phase === 'results' && s.result && s.result.winners.length) {
        const awards = {};
        for (const i of s.result.winners) for (const id of s.stories[i].authors) awards[id] = 2;
        out.push({ id: `ows-vote-${s.votingRound}`, label: '+2 to everyone who wrote the funniest story', awards });
      }
      if (s.phase === 'writing' && s.words.length) {
        const last = s.words[s.words.length - 1];
        out.push({ id: `ows-word-${s.stories.length}-${s.words.length}`, label: `+1 to ${ctx.name(last.by)} for “${last.word}”`, awards: { [last.by]: 1 } });
      }
      return out;
    },

    advanceLabel() {
      if (s.phase === 'writing') return `Skip ${ctx.name(current())}`;
      if (s.phase === 'voting') return 'Close voting';
      return null;
    },

    viewFor(playerId) {
      return {
        phase: s.phase,
        currentId: s.phase === 'writing' ? current() : null,
        myTurn: s.phase === 'writing' && current() === playerId,
        nextName: s.phase === 'writing' ? ctx.name(s.order[(s.turn + 1) % s.order.length]) : null,
        words: s.words.map((w) => ({ word: w.word, name: ctx.name(w.by) })),
        maxWords: ctx.settings().maxWords,
        stories: s.stories.map((st) => ({ text: st.text, authors: st.authors.map(ctx.name) })),
        myVote: s.votes[playerId] !== undefined ? s.votes[playerId] : null,
        votesIn: Object.keys(s.votes).length,
        voterCount: voters().length,
        result: s.phase === 'results' ? s.result : null,
      };
    },
  };
}

module.exports = {
  id: 'oneWordStory',
  name: 'One-Word Story',
  emoji: '📖',
  tagline: 'Build a story together, one word each. Aim for the funniest.',
  howTo: [
    'Players take turns adding exactly ONE word to the story.',
    'Too slow? Your turn is skipped and the story moves on.',
    'The game master taps “The End” (or the story ends at the word limit).',
    'Write a few stories, then vote for the funniest. The game master gives the points.',
  ],
  minPlayers: 2,
  settingsSchema,
  create,
  createOffline: require('./offline/oneWordStory').create,
  offlineHowTo: [
    'Take turns saying ONE word out loud. The game master types it, and the story grows on every phone.',
    'When the game master ends the story, the room picks the funniest out loud and the game master crowns it.',
  ],
};
