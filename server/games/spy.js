'use strict';

const { shuffle, pick, tally, normalizeWord } = require('./base');

/**
 * Spy Game
 * Everyone gets the same secret word except the spy. Take turns saying a
 * word close to it, then vote out the spy. A caught spy can still win by
 * guessing the word.
 */

const settingsSchema = {
  clueSeconds: { type: 'timer', label: 'Time per clue', default: 20, min: 5, max: 120, step: 5 },
  voteSeconds: { type: 'timer', label: 'Voting time', default: 45, min: 15, max: 180, step: 5, mode: 'online' },
  guessSeconds: { type: 'timer', label: 'Spy’s guess time', default: 30, min: 10, max: 120, step: 5, mode: 'online' },
  clueRounds: { type: 'number', label: 'Clue rounds before the vote', default: 2, min: 1, max: 5, step: 1 },
};

function create(ctx, saved) {
  const s =
    saved ||
    (() => {
      const card = ctx.deck('spy', ctx.data.spy).draw();
      return {
        phase: 'clues', // clues | voting | spyGuess | over
        order: shuffle(ctx.playerIds.slice()),
        spy: pick(ctx.playerIds),
        word: card.word,
        category: card.category,
        turn: 0,
        clues: [], // { by, text }
        votes: {}, // voterId -> targetId
        calledBy: null,
        outcome: null, // { winner: 'spy'|'group', reason, accused, counts, guess }
      };
    })();

  const current = () => s.order[s.turn % s.order.length];
  const round = () => Math.floor(s.clues.length / s.order.length) + 1;

  function startClue() {
    ctx.timer.start(ctx.settings().clueSeconds, 'clue');
  }

  function giveClue(id, text) {
    s.clues.push({ by: id, text });
    s.turn = (s.turn + 1) % s.order.length;
    if (s.clues.length >= s.order.length * ctx.settings().clueRounds) return openVoting(null);
    startClue();
  }

  function openVoting(calledBy) {
    s.phase = 'voting';
    s.calledBy = calledBy;
    s.votes = {};
    ctx.timer.start(ctx.settings().voteSeconds, 'vote');
  }

  function closeVoting() {
    ctx.timer.reset();
    const { counts, top } = tally(s.votes);
    if (top.length === 1 && top[0] === s.spy) {
      s.phase = 'spyGuess';
      s.outcome = { accused: s.spy, counts };
      ctx.timer.start(ctx.settings().guessSeconds, 'guess');
      return;
    }
    if (top.length === 1) {
      s.outcome = { accused: top[0], counts };
      return finish('spy', `${ctx.name(top[0])} was not the spy`);
    }
    s.outcome = { accused: null, counts };
    finish('spy', top.length > 1 ? 'The vote was a tie' : 'Nobody voted');
  }

  function finish(winner, reason) {
    ctx.timer.reset();
    s.phase = 'over';
    s.outcome = { ...(s.outcome || {}), winner, reason };
  }

  const voters = () => s.order.filter((id) => ctx.inRoom(id));

  return {
    state: s,

    onExpire(label) {
      if (label === 'clue' && s.phase === 'clues') giveClue(current(), null);
      else if (label === 'vote' && s.phase === 'voting') closeVoting();
      else if (label === 'guess' && s.phase === 'spyGuess' && !s.outcome.guess) finish('group', 'The spy ran out of time to guess');
    },

    start() {
      startClue();
    },

    onAction(playerId, action) {
      const inGame = s.order.includes(playerId);
      switch (action.type) {
        case 'clue': {
          if (s.phase !== 'clues') throw new Error('Not giving clues right now');
          if (playerId !== current()) throw new Error("It's not your turn");
          const text = String(action.text || '').trim().slice(0, 40) || null;
          giveClue(playerId, text);
          return null;
        }
        case 'callVote':
          if (s.phase !== 'clues') throw new Error('Voting already started');
          if (!inGame && !ctx.isHost(playerId)) throw new Error('Only players can call a vote');
          openVoting(playerId);
          return null;
        case 'vote': {
          if (s.phase !== 'voting') throw new Error('Voting is closed');
          if (!inGame) throw new Error('Only players can vote');
          const target = String(action.target || '');
          if (!s.order.includes(target)) throw new Error('Pick a player');
          if (target === playerId) throw new Error("You can't vote for yourself");
          s.votes[playerId] = target;
          if (voters().every((id) => s.votes[id])) closeVoting();
          return null;
        }
        case 'guess': {
          if (s.phase !== 'spyGuess') throw new Error('Not guessing right now');
          if (playerId !== s.spy) throw new Error('Only the spy guesses');
          if (s.outcome.guess) throw new Error('You already guessed. The game master is judging.');
          const guess = String(action.word || '').trim().slice(0, 40);
          if (!guess) return { rejected: 'Type a guess' };
          s.outcome.guess = guess;
          ctx.timer.reset(); // the clock stops while the game master judges
          return null;
        }
        case 'judgeGuess': {
          if (!ctx.isHost(playerId)) throw new Error('Only the game master judges the guess');
          if (s.phase !== 'spyGuess') throw new Error('Not guessing right now');
          const said = s.outcome.guess ? `“${s.outcome.guess}”` : 'their guess';
          if (action.correct) finish('spy', `The game master accepted ${said}. The spy steals the win!`);
          else finish('group', `The game master ruled ${said} wrong!`);
          return null;
        }
        default:
          throw new Error('Unknown action');
      }
    },

    onTimeout() {
      if (s.phase === 'clues') giveClue(current(), null);
      else if (s.phase === 'voting') closeVoting();
      else if (s.phase === 'spyGuess' && !s.outcome.guess) finish('group', 'The spy ran out of time to guess');
    },

    onPlayerLeft(id) {
      if (s.phase === 'over') return;
      if (id === s.spy) {
        ctx.timer.reset();
        s.phase = 'over';
        s.outcome = { ...(s.outcome || {}), winner: 'none', reason: 'The spy left the room' };
        return;
      }
      const idx = s.order.indexOf(id);
      if (idx === -1) return;
      const wasCurrent = s.phase === 'clues' && current() === id;
      s.order.splice(idx, 1);
      delete s.votes[id];
      if (idx < s.turn) s.turn--;
      s.turn %= s.order.length;
      if (s.order.length < 3) {
        s.outcome = s.outcome || {};
        return finish('spy', 'Not enough players left');
      }
      if (wasCurrent) startClue();
      if (s.phase === 'voting' && voters().every((p) => s.votes[p])) closeVoting();
    },

    suggestions() {
      if (s.phase !== 'over' || !s.outcome) return [];
      if (s.outcome.winner === 'spy') {
        return [{ id: 'spy-win', label: `+2 to ${ctx.name(s.spy)} (spy wins)`, awards: { [s.spy]: 2 } }];
      }
      if (s.outcome.winner === 'group') {
        const awards = {};
        for (const id of s.order) if (id !== s.spy) awards[id] = 1;
        return [{ id: 'spy-group', label: '+1 to everyone except the spy (group wins)', awards }];
      }
      return [];
    },

    advanceLabel() {
      if (s.phase === 'clues') return `Skip ${ctx.name(current())}`;
      if (s.phase === 'voting') return 'Close voting';
      if (s.phase === 'spyGuess' && !s.outcome.guess) return 'Time’s up for the spy';
      return null;
    },

    viewFor(playerId) {
      const over = s.phase === 'over';
      const inGame = s.order.includes(playerId) || playerId === s.spy;
      const isSpy = playerId === s.spy;
      const view = {
        phase: s.phase,
        inGame,
        isSpy,
        category: s.category,
        word: over || (inGame && !isSpy) ? s.word : null,
        round: Math.min(round(), ctx.settings().clueRounds),
        rounds: ctx.settings().clueRounds,
        currentId: s.phase === 'clues' ? current() : null,
        myTurn: s.phase === 'clues' && current() === playerId,
        clues: s.clues.map((c) => ({ name: ctx.name(c.by), text: c.text })),
        players: s.order.map((id) => ({ id, name: ctx.name(id) })),
        calledBy: s.calledBy ? ctx.name(s.calledBy) : null,
        myVote: s.votes[playerId] || null,
        votesIn: Object.keys(s.votes).length,
        voterCount: voters().length,
      };
      if (s.phase === 'spyGuess') {
        view.accused = ctx.name(s.spy);
        view.guess = s.outcome.guess || null;
      }
      if (ctx.isHost(playerId)) {
        // The umpire sees every secret.
        view.word = s.word;
        view.spyName = ctx.name(s.spy);
        view.spyId = s.spy;
        view.guessMatches = s.outcome && s.outcome.guess ? normalizeWord(s.outcome.guess) === normalizeWord(s.word) : null;
        view.voteDetail = Object.entries(s.votes).map(([v, t]) => ({ voter: ctx.name(v), target: ctx.name(t) }));
      }
      if (over) {
        const counts = (s.outcome && s.outcome.counts) || {};
        view.outcome = {
          winner: s.outcome.winner,
          reason: s.outcome.reason,
          spyName: ctx.name(s.spy),
          accused: s.outcome.accused ? ctx.name(s.outcome.accused) : null,
          guess: s.outcome.guess || null,
          votes: Object.entries(counts).map(([id, n]) => ({ name: ctx.name(id), n })).sort((a, b) => b.n - a.n),
        };
      }
      return view;
    },
  };
}

module.exports = {
  id: 'spy',
  name: 'Spy Game',
  emoji: '🕵️',
  tagline: 'Everyone knows the secret word… except the spy. Find them.',
  howTo: [
    'Everyone sees the same secret word except one player: the spy, who only sees the category.',
    'On your turn, say (or type) a word close to the secret word. Not too obvious, or the spy will catch on!',
    'After the clue rounds, or when anyone taps “Call a vote”, everyone votes for who they think the spy is.',
    'Catch the spy and they get one guess at the word to steal the win. The game master judges the guess and gives the points.',
  ],
  minPlayers: 3,
  settingsSchema,
  createOffline: require('./offline/spy').create,
  offlineHowTo: [
    'Your phone shows your role: the secret word, or “You are the SPY” and the category.',
    'Take turns saying a word close to the secret word out loud. The game master moves the turn on.',
    'Then vote by hand. The game master taps the player the room voted out.',
    'Caught the spy? The group wins. Wrong person? They’re out and the rest go again. If only 2 players are left, the spy wins.',
  ],
  checkData: (data) => (data.spy.length ? null : 'No spy words loaded: add some to server/data/spyWords.json'),
  create,
};
