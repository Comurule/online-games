'use strict';

const { shuffle, pick } = require('../base');

/**
 * Spy Game: offline (in person). Phones show each player's own role card and
 * whose turn it is; clues are spoken out loud. The GM moves turns on, then
 * records who the room voted out (by hand).
 *   - Voted out the spy → round over, group wins (no spy guess).
 *   - Voted out someone else → they're out; the rest repeat clues + vote.
 *   - Only 2 players left without catching the spy → spy wins.
 */

function create(ctx, saved) {
  const s =
    saved ||
    (() => {
      const card = ctx.deck('spy', ctx.data.spy).draw();
      return {
        phase: 'clues', // clues | voting | notSpy | over
        order: shuffle(ctx.playerIds.slice()), // players still in
        all: ctx.playerIds.slice(),
        spy: pick(ctx.playerIds),
        word: card.word,
        category: card.category,
        turn: 0,
        given: 0, // clues given this cycle
        cycle: 1,
        out: [], // eliminated non-spies, in order
        lastOut: null,
        outcome: null, // { winner, reason }
      };
    })();

  const current = () => s.order[s.turn % s.order.length];
  const cluesPerCycle = () => s.order.length * ctx.settings().clueRounds;

  function startClue() {
    ctx.timer.start(ctx.settings().clueSeconds, 'clue');
  }

  function nextClue() {
    s.given++;
    s.turn = (s.turn + 1) % s.order.length;
    if (s.given >= cluesPerCycle()) return openVoting();
    startClue();
  }

  function openVoting() {
    ctx.timer.reset();
    s.phase = 'voting';
  }

  function finish(winner, reason) {
    ctx.timer.reset();
    s.phase = 'over';
    s.outcome = { winner, reason };
  }

  function voteOut(target) {
    if (target === s.spy) return finish('group', `${ctx.name(target)} was the spy!`);
    s.order = s.order.filter((id) => id !== target);
    s.out.push(target);
    s.lastOut = target;
    if (s.order.length <= 2) {
      return finish('spy', `${ctx.name(target)} was NOT the spy. Only 2 players are left, so the spy wins!`);
    }
    s.phase = 'notSpy';
  }

  function newCycle() {
    s.cycle++;
    s.given = 0;
    s.turn = 0;
    s.phase = 'clues';
    startClue();
  }

  return {
    state: s,

    onExpire(label) {
      if (label === 'clue' && s.phase === 'clues') nextClue();
    },

    start() {
      startClue();
    },

    onAction(playerId, action) {
      if (!ctx.isHost(playerId)) throw new Error('The game master runs this game');
      switch (action.type) {
        case 'next':
          if (s.phase !== 'clues') throw new Error('Not giving clues right now');
          nextClue();
          return null;
        case 'voteNow':
          if (s.phase !== 'clues') throw new Error('Not giving clues right now');
          openVoting();
          return null;
        case 'voteOut': {
          if (s.phase !== 'voting') throw new Error('Not voting right now');
          const target = String(action.target || '');
          if (!s.order.includes(target)) throw new Error('Pick a player who is still in');
          voteOut(target);
          return null;
        }
        case 'continue':
          if (s.phase !== 'notSpy') throw new Error('Nothing to continue');
          newCycle();
          return null;
        default:
          throw new Error('Unknown action');
      }
    },

    onTimeout() {
      if (s.phase === 'clues') nextClue();
      else if (s.phase === 'notSpy') newCycle();
    },

    onPlayerLeft(id) {
      if (s.phase === 'over') return;
      if (id === s.spy) return finish('none', 'The spy left the room');
      const idx = s.order.indexOf(id);
      if (idx === -1) return;
      const wasCurrent = s.phase === 'clues' && current() === id;
      s.order.splice(idx, 1);
      if (s.order.length <= 2) return finish('spy', 'Only 2 players are left, so the spy wins!');
      if (idx < s.turn) s.turn--;
      s.turn %= s.order.length;
      if (wasCurrent) startClue();
    },

    suggestions() {
      if (s.phase !== 'over' || !s.outcome) return [];
      if (s.outcome.winner === 'spy') {
        return [{ id: 'spyo-win', label: `+2 to ${ctx.name(s.spy)} (spy wins)`, awards: { [s.spy]: 2 } }];
      }
      if (s.outcome.winner === 'group') {
        const awards = {};
        for (const id of s.all) if (id !== s.spy) awards[id] = 1;
        return [{ id: 'spyo-group', label: '+1 to everyone except the spy (group wins)', awards }];
      }
      return [];
    },

    advanceLabel() {
      if (s.phase === 'clues') return `Next (after ${ctx.name(current())})`;
      if (s.phase === 'notSpy') return 'Next clue round';
      return null;
    },

    viewFor(playerId) {
      const isGm = ctx.isHost(playerId);
      const over = s.phase === 'over';
      const dealt = s.all.includes(playerId);
      const isSpy = playerId === s.spy;
      const view = {
        phase: s.phase,
        inGame: dealt,
        isSpy,
        isOut: s.out.includes(playerId),
        category: s.category,
        word: over || isGm || (dealt && !isSpy) ? s.word : null,
        round: Math.min(Math.floor(s.given / s.order.length) + 1, ctx.settings().clueRounds),
        rounds: ctx.settings().clueRounds,
        cycle: s.cycle,
        currentId: s.phase === 'clues' ? current() : null,
        myTurn: s.phase === 'clues' && current() === playerId,
        order: s.order.map((id) => ({ id, name: ctx.name(id) })),
        out: s.out.map(ctx.name),
        lastOut: s.phase === 'notSpy' && s.lastOut ? ctx.name(s.lastOut) : null,
      };
      if (isGm) {
        view.spyName = ctx.name(s.spy);
        view.spyId = s.spy;
      }
      if (over) {
        view.outcome = { ...s.outcome, spyName: ctx.name(s.spy) };
      }
      return view;
    },
  };
}

module.exports = { create };
