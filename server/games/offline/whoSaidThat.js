'use strict';

const { shuffle } = require('../base');

/**
 * Who Said That?: offline (in person).
 * Players type confessions on their phones; the server shuffles them and
 * hides authors from everyone but the GM. Each confession is shown on every
 * phone, the room argues out loud, then the GM reveals who wrote it.
 */

const MAX_LEN = 280;

function create(ctx, saved) {
  const prompts = ctx.deck('confessionPrompts', ctx.data.confessionPrompts);
  const isNew = !saved;
  const s = saved || {
    phase: 'writing', // writing | showing | revealed | over
    players: ctx.playerIds.slice(),
    submissions: {},
    prompt: {},
    entries: [], // { by, text }
    index: 0,
    note: null,
  };
  if (isNew) for (const id of s.players) s.prompt[id] = prompts.draw();

  const entry = () => s.entries[s.index];
  const present = () => s.players.filter((id) => ctx.inRoom(id));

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
    s.phase = 'showing';
  }

  function reveal() {
    s.phase = 'revealed';
  }

  function next() {
    if (s.index + 1 >= s.entries.length) {
      s.phase = 'over';
      return;
    }
    s.index++;
    s.phase = 'showing';
  }

  return {
    state: s,

    onExpire(label) {
      if (label === 'write' && s.phase === 'writing') closeWriting();
    },

    start() {
      ctx.timer.start(ctx.settings().writeSeconds, 'write');
    },

    onAction(playerId, action) {
      const isGm = ctx.isHost(playerId);
      switch (action.type) {
        case 'submit': {
          if (s.phase !== 'writing') throw new Error('Writing time is over');
          if (!s.players.includes(playerId)) throw new Error('You joined after this round started');
          const text = String(action.text || '').trim().slice(0, MAX_LEN);
          if (text.length < 3) return { rejected: 'Write a bit more' };
          s.submissions[playerId] = text;
          if (present().every((id) => s.submissions[id])) closeWriting();
          return null;
        }
        case 'newPrompt':
          if (s.phase !== 'writing' || !s.players.includes(playerId)) return null;
          s.prompt[playerId] = prompts.draw();
          return null;
        case 'reveal':
          if (!isGm) throw new Error('Only the game master reveals');
          if (s.phase !== 'showing') throw new Error('Nothing to reveal');
          reveal();
          return null;
        case 'next':
          if (!isGm) throw new Error('Only the game master moves on');
          if (s.phase !== 'revealed') throw new Error('Reveal the author first');
          next();
          return null;
        default:
          throw new Error('Unknown action');
      }
    },

    onTimeout() {
      if (s.phase === 'writing') closeWriting();
      else if (s.phase === 'showing') reveal();
      else if (s.phase === 'revealed') next();
    },

    onPlayerLeft() {
      if (s.phase === 'writing' && present().length && present().every((p) => s.submissions[p])) closeWriting();
    },

    suggestions() {
      if (s.phase !== 'revealed') return [];
      const e = entry();
      return [{ id: `wsto-${s.index}`, label: `+1 to ${ctx.name(e.by)} (nobody guessed it)`, awards: { [e.by]: 1 } }];
    },

    advanceLabel() {
      if (s.phase === 'writing') return 'Close writing';
      if (s.phase === 'showing') return 'Reveal author';
      if (s.phase === 'revealed') return s.index + 1 >= s.entries.length ? 'Finish' : 'Next confession';
      return null;
    },

    viewFor(playerId) {
      const isGm = ctx.isHost(playerId);
      const inGame = s.players.includes(playerId);
      const view = { phase: s.phase, inGame, note: s.note };
      if (s.phase === 'writing') {
        view.prompt = s.prompt[playerId] || null;
        view.mySubmission = s.submissions[playerId] || null;
        view.submitted = present().filter((id) => s.submissions[id]).length;
        view.total = present().length;
        view.maxLen = MAX_LEN;
        if (isGm) {
          view.gmSubmissions = present().map((id) => ({ name: ctx.name(id), text: s.submissions[id] || null }));
        }
      }
      if (s.phase === 'showing' || s.phase === 'revealed') {
        const e = entry();
        view.text = e.text;
        view.index = s.index + 1;
        view.count = s.entries.length;
        view.isMine = e.by === playerId;
        // The author is hidden from players until the GM reveals it. The GM always sees it.
        view.author = s.phase === 'revealed' || isGm ? ctx.name(e.by) : null;
      }
      return view;
    },
  };
}

module.exports = { create };
