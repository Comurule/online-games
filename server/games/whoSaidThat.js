'use strict';

const { shuffle } = require('./base');

/**
 * Who Said That?
 * Everyone anonymously writes something funny, embarrassing or unexpected
 * about themselves. The confessions are revealed one at a time and the group
 * votes on who wrote each one.
 */

const settingsSchema = {
  writeSeconds: { type: 'timer', label: 'Writing time', default: 90, min: 30, max: 300, step: 15 },
  voteSeconds: { type: 'timer', label: 'Vote time per confession', default: 20, min: 10, max: 60, step: 5, mode: 'online' },
};

const MAX_LEN = 280;

function create(ctx, saved) {
  const prompts = ctx.deck('confessionPrompts', ctx.data.confessionPrompts);
  const isNew = !saved;
  const s = saved || {
    phase: 'writing', // writing | voting | reveal | over
    players: ctx.playerIds.slice(),
    submissions: {}, // playerId -> text
    prompt: {}, // playerId -> suggestion
    entries: [], // { by, text }
    index: 0,
    votes: {}, // voterId -> targetId (for the current entry)
    reveal: null,
    note: null,
  };
  if (isNew) for (const id of s.players) s.prompt[id] = prompts.draw();

  const entry = () => s.entries[s.index];
  const present = () => s.players.filter((id) => ctx.inRoom(id));
  const authors = () => [...new Set(s.entries.map((e) => e.by))];

  function closeWriting() {
    ctx.timer.reset();
    s.entries = shuffle(
      Object.entries(s.submissions)
        .filter(([id]) => ctx.inRoom(id))
        .map(([by, text]) => ({ by, text }))
    );
    if (s.entries.length < 2) {
      s.phase = 'over';
      s.note = 'Not enough confessions were written. Need at least 2.';
      return;
    }
    s.index = 0;
    openVote();
  }

  function openVote() {
    s.phase = 'voting';
    s.votes = {};
    s.reveal = null;
    ctx.timer.start(ctx.settings().voteSeconds, 'vote');
  }

  function revealEntry() {
    ctx.timer.reset();
    const e = entry();
    let fooled = 0;
    const guesses = [];
    const correctIds = [];
    for (const [voter, target] of Object.entries(s.votes)) {
      if (voter === e.by) continue; // the author's bluff vote doesn't count
      const correct = target === e.by;
      if (correct) correctIds.push(voter);
      else fooled++;
      guesses.push({ voter: ctx.name(voter), guess: ctx.name(target), correct });
    }
    s.reveal = { author: ctx.name(e.by), authorId: e.by, guesses, fooled, correctIds };
    s.phase = 'reveal';
  }

  function next() {
    if (s.index + 1 >= s.entries.length) {
      ctx.timer.reset();
      s.phase = 'over';
      return;
    }
    s.index++;
    openVote();
  }

  function allVoted() {
    return present().every((id) => s.votes[id]);
  }

  return {
    state: s,

    onExpire(label) {
      if (label === 'write' && s.phase === 'writing') closeWriting();
      else if (label === 'vote' && s.phase === 'voting') revealEntry();
    },

    start() {
      ctx.timer.start(ctx.settings().writeSeconds, 'write');
    },

    onAction(playerId, action) {
      const inGame = s.players.includes(playerId);
      switch (action.type) {
        case 'submit': {
          if (s.phase !== 'writing') throw new Error('Writing time is over');
          if (!inGame) throw new Error('You joined after this round started');
          const text = String(action.text || '').trim().slice(0, MAX_LEN);
          if (text.length < 3) return { rejected: 'Write a bit more' };
          s.submissions[playerId] = text;
          if (present().every((id) => s.submissions[id])) closeWriting();
          return null;
        }
        case 'newPrompt':
          if (s.phase !== 'writing' || !inGame) return null;
          s.prompt[playerId] = prompts.draw();
          return null;
        case 'vote': {
          if (s.phase !== 'voting') throw new Error('Voting is closed');
          if (!inGame) throw new Error('Only players can vote');
          const target = String(action.target || '');
          if (!authors().includes(target)) throw new Error('Pick one of the writers');
          if (target === playerId) throw new Error("You can't pick yourself: if it's yours, bluff!");
          s.votes[playerId] = target;
          if (allVoted()) revealEntry();
          return null;
        }
        case 'next':
          if (!ctx.isHost(playerId)) throw new Error('Only the game master can move on');
          if (s.phase !== 'reveal') throw new Error('Nothing to move on from');
          next();
          return null;
        default:
          throw new Error('Unknown action');
      }
    },

    onTimeout() {
      if (s.phase === 'writing') closeWriting();
      else if (s.phase === 'voting') revealEntry();
      else if (s.phase === 'reveal') next();
    },

    onPlayerLeft(id) {
      if (s.phase === 'writing' && present().length && present().every((p) => s.submissions[p])) closeWriting();
      else if (s.phase === 'voting' && allVoted()) revealEntry();
      void id;
    },

    suggestions() {
      if (s.phase !== 'reveal' || !s.reveal) return [];
      const r = s.reveal;
      const out = [];
      if (r.correctIds.length) {
        const awards = {};
        for (const id of r.correctIds) awards[id] = 1;
        out.push({ id: `wst-right-${s.index}`, label: `+1 to each correct guesser (${r.correctIds.length})`, awards });
      }
      if (r.fooled) {
        out.push({ id: `wst-fooled-${s.index}`, label: `+${r.fooled} to ${r.author} (fooled ${r.fooled})`, awards: { [r.authorId]: r.fooled } });
      }
      return out;
    },

    advanceLabel() {
      if (s.phase === 'writing') return 'Close writing';
      if (s.phase === 'voting') return 'Reveal now';
      if (s.phase === 'reveal') return s.index + 1 >= s.entries.length ? 'Show results' : 'Next confession';
      return null;
    },

    viewFor(playerId) {
      const inGame = s.players.includes(playerId);
      const isGm = ctx.isHost(playerId);
      const view = { phase: s.phase, inGame, note: s.note };
      if (isGm) {
        // The umpire sees every secret: who wrote what, and who voted for whom.
        view.gmSubmissions = s.players
          .filter((id) => ctx.inRoom(id))
          .map((id) => ({ name: ctx.name(id), text: s.submissions[id] || null }));
        if (s.phase === 'voting' || s.phase === 'reveal') {
          view.gmAuthor = ctx.name(entry().by);
          view.gmVotes = Object.entries(s.votes).map(([v, t]) => ({ voter: ctx.name(v), target: ctx.name(t), correct: t === entry().by }));
        }
      }
      if (s.phase === 'writing') {
        view.prompt = s.prompt[playerId] || null;
        view.mySubmission = s.submissions[playerId] || null;
        view.submitted = present().filter((id) => s.submissions[id]).length;
        view.total = present().length;
        view.maxLen = MAX_LEN;
      }
      if (s.phase === 'voting' || s.phase === 'reveal') {
        const e = entry();
        view.text = e.text;
        view.index = s.index + 1;
        view.count = s.entries.length;
        view.isMine = e.by === playerId;
        view.candidates = authors()
          .filter((id) => id !== playerId)
          .map((id) => ({ id, name: ctx.name(id) }));
        view.myVote = s.votes[playerId] || null;
        view.votesIn = Object.keys(s.votes).length;
        view.voterCount = present().length;
      }
      if (s.phase === 'reveal') {
        const { correctIds, authorId, ...pub } = s.reveal;
        view.reveal = pub;
      }
      return view;
    },
  };
}

module.exports = {
  id: 'whoSaidThat',
  name: 'Who Said That?',
  emoji: '🤫',
  tagline: 'Anonymous confessions. Guess who wrote each one.',
  howTo: [
    'Everyone secretly writes something funny, embarrassing or unexpected about themselves.',
    'Confessions are shown one at a time, with no names, and everyone votes on who wrote it.',
    'If it’s yours, vote for someone else to bluff!',
    'The game master sees who wrote what and gives the points after each reveal.',
  ],
  minPlayers: 3,
  settingsSchema,
  create,
  createOffline: require('./offline/whoSaidThat').create,
  offlinePlayerActions: ['submit', 'newPrompt'],
  offlineHowTo: [
    'Everyone secretly types a confession on their phone. Only the game master can see who wrote what.',
    'Each confession appears on every phone. Argue out loud about who wrote it!',
    'The game master reveals the author and gives the points.',
  ],
};
