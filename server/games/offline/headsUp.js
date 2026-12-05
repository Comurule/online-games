'use strict';

const { shuffle } = require('../base');

/**
 * Heads Up: offline (in person). The GM's device runs everything; phones watch.
 *   ready    everyone sees which team is up (and who gives clues)
 *   turn     GM taps Start: only the GM sees the word + close words; the timer runs
 *   judging  timer ends (or GM ends it): GM marks Got it / Missed
 *   result   everyone sees the round's result and the totals; GM moves to the next team
 */

function create(ctx, saved) {
  const deck = ctx.deck('headsUp', ctx.data.headsUp);
  const shuffled = saved ? [] : shuffle(ctx.playerIds.slice());
  const s = saved || {
    phase: 'ready', // ready | turn | judging | result | over
    teams: [
      { name: 'Team Red', members: shuffled.filter((_, i) => i % 2 === 0), giverIdx: 0, score: 0 },
      { name: 'Team Blue', members: shuffled.filter((_, i) => i % 2 === 1), giverIdx: 0, score: 0 },
    ],
    teamTurn: 0,
    turnsPlayed: 0,
    card: null,
    last: null, // { n, teamIdx, team, giver, word, taboo, got, points }
  };

  const team = () => s.teams[s.teamTurn];
  const giver = () => team().members[team().giverIdx % team().members.length];
  const teamOf = (id) => s.teams.findIndex((t) => t.members.includes(id));
  const totalTurns = () => ctx.settings().rounds * 2;

  function startTurn() {
    s.card = deck.draw();
    s.phase = 'turn';
    ctx.timer.start(ctx.settings().roundSeconds, 'turn');
  }

  function endTurn() {
    ctx.timer.reset();
    s.phase = 'judging';
  }

  function judge(got) {
    const points = got ? ctx.settings().pointsPerRound : 0;
    team().score += points;
    s.turnsPlayed++;
    s.last = {
      n: s.turnsPlayed,
      teamIdx: s.teamTurn,
      team: team().name,
      giver: ctx.name(giver()),
      word: s.card.word,
      taboo: s.card.taboo,
      got,
      points,
    };
    s.card = null;
    s.phase = 'result';
  }

  function next() {
    team().giverIdx++;
    s.teamTurn = 1 - s.teamTurn;
    s.phase = s.turnsPlayed >= totalTurns() ? 'over' : 'ready';
  }

  return {
    state: s,

    onExpire(label) {
      if (label === 'turn' && s.phase === 'turn') endTurn();
    },

    start() {
      // Waits in "ready" until the GM taps Start.
    },

    onAction(playerId, action) {
      if (!ctx.isHost(playerId)) throw new Error('The game master runs this game');
      switch (action.type) {
        case 'startTurn':
          if (s.phase !== 'ready') throw new Error('Not ready to start');
          startTurn();
          return null;
        case 'endTurn':
          if (s.phase !== 'turn') throw new Error('No turn running');
          endTurn();
          return null;
        case 'judge':
          if (s.phase !== 'judging') throw new Error('Nothing to judge yet');
          judge(Boolean(action.got));
          return null;
        case 'next':
          if (s.phase !== 'result') throw new Error('Score the round first');
          next();
          return null;
        default:
          throw new Error('Unknown action');
      }
    },

    onTimeout() {
      if (s.phase === 'ready') startTurn();
      else if (s.phase === 'turn') endTurn();
      else if (s.phase === 'result') next();
    },

    onPlayerLeft(id) {
      const t = teamOf(id);
      if (t === -1) return;
      const members = s.teams[t].members;
      const idx = members.indexOf(id);
      members.splice(idx, 1);
      if (idx < s.teams[t].giverIdx) s.teams[t].giverIdx--;
      if (members.length === 0 && s.phase !== 'over') {
        ctx.timer.reset();
        s.phase = 'over';
      }
    },

    suggestions() {
      const out = [];
      const l = s.last;
      if (l && l.got && (s.phase === 'result' || s.phase === 'ready' || s.phase === 'over')) {
        const awards = {};
        for (const id of s.teams[l.teamIdx].members) awards[id] = l.points;
        out.push({ id: `huo-${l.n}`, label: `+${l.points} to each of ${l.team} (got “${l.word}”)`, awards });
      }
      if (s.phase === 'over') {
        const [a, b] = s.teams;
        if (a.score !== b.score) {
          const w = a.score > b.score ? a : b;
          const awards = {};
          for (const id of w.members) awards[id] = 2;
          out.push({ id: 'huo-win', label: `+2 to each of ${w.name} (winners)`, awards });
        }
      }
      return out;
    },

    advanceLabel() {
      if (s.phase === 'ready') return 'Start';
      if (s.phase === 'turn') return 'End turn';
      if (s.phase === 'result') return s.turnsPlayed >= totalTurns() ? 'Final results' : 'Next team';
      return null;
    },

    viewFor(playerId) {
      const isGm = ctx.isHost(playerId);
      const live = s.phase === 'ready' || s.phase === 'turn' || s.phase === 'judging';
      return {
        phase: s.phase,
        teams: s.teams.map((t, i) => ({
          name: t.name,
          score: t.score,
          members: t.members.map((id) => ({ id, name: ctx.name(id) })),
          playing: live && i === s.teamTurn,
        })),
        myTeam: teamOf(playerId),
        teamName: live ? team().name : null,
        giverName: live ? ctx.name(giver()) : null,
        isGiver: live && playerId === giver(),
        // Only the GM sees the card while the round is live.
        card: isGm && (s.phase === 'turn' || s.phase === 'judging') ? s.card : null,
        // Everyone sees the round result only after the GM has scored it.
        last: s.phase === 'result' || s.phase === 'ready' || s.phase === 'over' ? s.last : null,
        round: Math.min(Math.floor(s.turnsPlayed / 2) + 1, ctx.settings().rounds),
        rounds: ctx.settings().rounds,
        pointsPerRound: ctx.settings().pointsPerRound,
        finalTurn: s.turnsPlayed >= totalTurns(),
      };
    },
  };
}

module.exports = { create };
