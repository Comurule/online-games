'use strict';

const { shuffle } = require('./base');

/**
 * Last Letter, First Word
 * Each word must start with the last letter of the previous word. No repeats.
 * Run out of time and you're out. Last player standing wins.
 */

const settingsSchema = {
  turnSeconds: { type: 'timer', label: 'Time per turn', default: 3, min: 2, max: 30, step: 1 },
  checkDictionary: { type: 'bool', label: 'Words must be in the dictionary', default: true },
};

/** `saved` is the game's JSON state from a previous request (omitted for a new game). */
function create(ctx, saved) {
  const s = saved || {
    phase: 'playing', // playing | over
    order: shuffle(ctx.playerIds.slice()),
    alive: ctx.playerIds.slice(), // ids still in
    turn: 0, // index into order
    letter: null, // required first letter (null = any)
    words: [], // { word, by }
    out: [], // { id, reason } in elimination order
    errors: {}, // playerId -> message for their latest rejected word
    winner: null,
  };
  const isAlive = (id) => s.alive.includes(id);

  const current = () => s.order[s.turn];

  function startTurn() {
    s.errors = {};
    ctx.timer.start(ctx.settings().turnSeconds, 'turn');
  }

  function nextAlive() {
    for (let step = 1; step <= s.order.length; step++) {
      const i = (s.turn + step) % s.order.length;
      if (isAlive(s.order[i])) return i;
    }
    return s.turn;
  }

  function eliminate(id, reason) {
    if (s.phase !== 'playing' || !isAlive(id)) return;
    s.alive = s.alive.filter((x) => x !== id);
    s.out.push({ id, reason });
    if (s.alive.length <= 1) return finish();
    if (id === current()) {
      s.turn = nextAlive();
      startTurn();
    }
  }

  function finish() {
    ctx.timer.reset();
    s.phase = 'over';
    s.winner = s.alive[0] || null;
  }

  /** GM umpire: the last word doesn't count. Its player is out and the letter goes back. */
  function rejectLast() {
    const last = s.words.pop();
    if (!last) throw new Error('No word to reject');
    const prev = s.words[s.words.length - 1];
    s.letter = prev ? prev.word[prev.word.length - 1] : null;
    const wasCurrent = last.by === current();
    eliminate(last.by, `said “${last.word}”: rejected by the game master`);
    // If the turn didn't move, the current player now needs the restored letter: restart their clock.
    if (s.phase === 'playing' && !wasCurrent) startTurn();
  }

  function check(word) {
    if (!/^[a-z]+$/.test(word)) return 'Letters only, one word';
    if (word.length < 2) return 'Too short';
    if (s.letter && word[0] !== s.letter) return `Must start with "${s.letter.toUpperCase()}"`;
    if (s.words.some((w) => w.word === word)) return `"${word}" was already said`;
    const dict = ctx.data.dictionary;
    if (ctx.settings().checkDictionary && dict.size > 0 && !dict.has(word)) return `"${word}" isn't in the dictionary`;
    return null;
  }

  return {
    state: s,

    start() {
      startTurn();
    },

    onExpire(label) {
      if (label === 'turn') eliminate(current(), 'ran out of time');
    },

    onAction(playerId, action) {
      if (action.type === 'rejectLast') {
        if (!ctx.isHost(playerId)) throw new Error('Only the game master can reject a word');
        if (s.phase !== 'playing') throw new Error('The game is over');
        rejectLast();
        return null;
      }
      if (action.type !== 'word') throw new Error('Unknown action');
      if (s.phase !== 'playing') throw new Error('The game is over');
      if (playerId !== current()) throw new Error("It's not your turn");
      const word = String(action.word || '').trim().toLowerCase();
      const problem = check(word);
      if (problem) {
        // Rejected words don't eliminate: the clock keeps running, so try again fast.
        s.errors[playerId] = problem;
        return { rejected: problem };
      }
      s.words.push({ word, by: playerId });
      s.letter = word[word.length - 1];
      s.turn = nextAlive();
      startTurn();
      return null;
    },

    onTimeout() {
      eliminate(current(), 'was knocked out by the game master');
    },

    onPlayerLeft(id) {
      eliminate(id, 'left the room');
    },

    suggestions() {
      const out = [];
      if (s.phase === 'over' && s.winner) {
        out.push({ id: 'll-winner', label: `+3 to ${ctx.name(s.winner)} (winner)`, awards: { [s.winner]: 3 } });
      }
      const last = s.words[s.words.length - 1];
      if (last) {
        out.push({ id: `ll-word-${s.words.length}`, label: `+1 to ${ctx.name(last.by)} for “${last.word}”`, awards: { [last.by]: 1 } });
      }
      return out;
    },

    advanceLabel() {
      return s.phase === 'playing' ? `Knock out ${ctx.name(current())}` : null;
    },

    viewFor(playerId) {
      return {
        phase: s.phase,
        letter: s.letter,
        currentId: s.phase === 'playing' ? current() : null,
        myTurn: s.phase === 'playing' && playerId === current(),
        error: s.errors[playerId] || null,
        order: s.order.map((id) => ({ id, name: ctx.name(id), alive: isAlive(id) })),
        words: s.words.slice(-40).map((w) => ({ word: w.word, name: ctx.name(w.by) })),
        wordCount: s.words.length,
        out: s.out.map((o) => ({ name: ctx.name(o.id), reason: o.reason })),
        winner: s.winner ? ctx.name(s.winner) : null,
      };
    },
  };
}

module.exports = {
  id: 'lastLetter',
  name: 'Last Letter, First Word',
  emoji: '🔤',
  tagline: 'Start your word with the last letter of the one before. Too slow and you’re out.',
  howTo: [
    'The first player can say any word.',
    'Each next word must start with the last letter of the previous word (Elephant → Tiger → Rabbit).',
    'No repeating words. A wrong word doesn’t knock you out, but the clock keeps running.',
    'When time runs out you’re eliminated. The game master can also reject a word, which knocks its player out.',
    'The last player standing wins. The game master gives the points.',
  ],
  minPlayers: 2,
  settingsSchema,
  create,
  createOffline: require('./offline/lastLetter').create,
  offlineHowTo: [
    'Say your word out loud. It must start with the last letter of the previous word, with no repeats.',
    'The game master types it in and the app checks it. Everyone sees the chain grow.',
    'Too slow, or a bad word? The game master knocks you out. The last player standing wins.',
  ],
};
