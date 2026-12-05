'use strict';

const { shuffle } = require('./base');

/**
 * Heads Up
 * Two teams. The clue-giver describes the word on their screen without saying
 * it or any of its banned "close" words while their team guesses out loud.
 * The game master is the umpire: they see the card and tap Got it / Foul.
 */

const settingsSchema = {
  roundSeconds: { type: 'timer', label: 'Time per turn', default: 60, min: 15, max: 180, step: 5 },
  rounds: { type: 'number', label: 'Rounds (each team plays once per round)', default: 3, min: 1, max: 10, step: 1 },
  pointsPerRound: { type: 'number', label: 'Team points for a word they got', default: 1, min: 1, max: 5, step: 1, mode: 'offline' },
};

const TEAM_NAMES = ['Team Red', 'Team Blue'];

function create(ctx, saved) {
  const deck = ctx.deck('headsUp', ctx.data.headsUp);
  const shuffled = saved ? [] : shuffle(ctx.playerIds.slice());
  const s = saved || {
    phase: 'ready', // ready | turn | over
    teams: [
      { name: TEAM_NAMES[0], members: shuffled.filter((_, i) => i % 2 === 0), giverIdx: 0, score: 0 },
      { name: TEAM_NAMES[1], members: shuffled.filter((_, i) => i % 2 === 1), giverIdx: 0, score: 0 },
    ],
    teamTurn: 0,
    turnsPlayed: 0,
    card: null,
    log: [], // this turn: { word, result: 'got'|'skip'|'foul' }
    lastTurn: null, // { team, giver, log, points }
  };

  const team = () => s.teams[s.teamTurn];
  const other = () => s.teams[1 - s.teamTurn];
  const giver = () => team().members[team().giverIdx % team().members.length];
  const teamOf = (id) => s.teams.findIndex((t) => t.members.includes(id));

  function draw() {
    s.card = deck.draw();
  }

  function startTurn() {
    s.phase = 'turn';
    s.log = [];
    draw();
    ctx.timer.start(ctx.settings().roundSeconds, 'turn');
  }

  function mark(result) {
    s.log.push({ word: s.card.word, result });
    if (result === 'got') team().score += 1;
    if (result === 'foul') team().score -= 1;
    draw();
  }

  function endTurn() {
    ctx.timer.reset();
    const points = s.log.reduce((n, l) => n + (l.result === 'got' ? 1 : l.result === 'foul' ? -1 : 0), 0);
    s.lastTurn = { n: s.turnsPlayed + 1, teamIdx: s.teamTurn, team: team().name, giver: ctx.name(giver()), log: s.log, points };
    s.card = null;
    team().giverIdx++;
    s.turnsPlayed++;
    s.teamTurn = 1 - s.teamTurn;
    if (s.turnsPlayed >= ctx.settings().rounds * 2) return finish();
    s.phase = 'ready';
  }

  function finish() {
    ctx.timer.reset();
    s.phase = 'over';
  }

  return {
    state: s,

    onExpire(label) {
      if (label === 'turn' && s.phase === 'turn') endTurn();
    },

    start() {
      // Waits in "ready" until the clue-giver taps Start.
    },

    onAction(playerId, action) {
      switch (action.type) {
        case 'startTurn':
          if (s.phase !== 'ready') throw new Error('A turn is already running');
          if (playerId !== giver() && !ctx.isHost(playerId)) throw new Error('Waiting for the clue-giver to start');
          startTurn();
          return null;
        case 'got':
        case 'foul':
          if (s.phase !== 'turn') throw new Error('No turn running');
          if (!ctx.isHost(playerId)) throw new Error('The game master judges this');
          mark(action.type);
          return null;
        case 'skip':
          if (s.phase !== 'turn') throw new Error('No turn running');
          if (playerId !== giver() && !ctx.isHost(playerId)) throw new Error('Only the clue-giver can skip');
          mark('skip');
          return null;
        case 'endTurn':
          if (s.phase !== 'turn') throw new Error('No turn running');
          if (playerId !== giver() && !ctx.isHost(playerId)) throw new Error('Only the clue-giver can end the turn');
          endTurn();
          return null;
        default:
          throw new Error('Unknown action');
      }
    },

    onTimeout() {
      if (s.phase === 'turn') endTurn();
      else if (s.phase === 'ready') startTurn();
    },

    onPlayerLeft(id) {
      const t = teamOf(id);
      if (t === -1) return;
      const wasGiver = s.phase === 'turn' && giver() === id;
      if (wasGiver) endTurn();
      const members = s.teams[t].members;
      const idx = members.indexOf(id);
      members.splice(idx, 1);
      if (idx < s.teams[t].giverIdx) s.teams[t].giverIdx--;
      if (members.length === 0 && s.phase !== 'over') finish();
    },

    suggestions() {
      const out = [];
      const lt = s.lastTurn;
      if (lt && lt.points > 0 && s.phase !== 'turn') {
        const awards = {};
        for (const id of s.teams[lt.teamIdx].members) awards[id] = lt.points;
        out.push({ id: `hu-turn-${lt.n}`, label: `+${lt.points} to each of ${lt.team} (last turn)`, awards });
      }
      if (s.phase === 'over') {
        const [a, b] = s.teams;
        if (a.score !== b.score) {
          const w = a.score > b.score ? a : b;
          const awards = {};
          for (const id of w.members) awards[id] = 2;
          out.push({ id: 'hu-win', label: `+2 to each of ${w.name} (winners)`, awards });
        }
      }
      return out;
    },

    advanceLabel() {
      if (s.phase === 'turn') return 'End turn';
      if (s.phase === 'ready') return `Start ${ctx.name(giver())}’s turn`;
      return null;
    },

    viewFor(playerId) {
      const myTeam = teamOf(playerId);
      const isGiver = s.phase !== 'over' && playerId === giver();
      const isGm = ctx.isHost(playerId);
      // Only the clue-giver and the game master (umpire) see the card.
      const seesCard = s.phase === 'turn' && (isGiver || isGm);
      return {
        phase: s.phase,
        teams: s.teams.map((t, i) => ({
          name: t.name,
          score: t.score,
          members: t.members.map((id) => ({ id, name: ctx.name(id) })),
          playing: i === s.teamTurn,
        })),
        myTeam,
        giverId: s.phase !== 'over' ? giver() : null,
        giverName: s.phase !== 'over' ? ctx.name(giver()) : null,
        isGiver,
        guessing: s.phase === 'turn' && myTeam === s.teamTurn && !isGiver,
        isGm,
        card: seesCard ? s.card : null,
        turnLog: s.phase === 'turn' ? s.log.map((l) => ({ result: l.result, word: seesCard ? l.word : null })) : [],
        lastTurn: s.lastTurn,
        round: Math.min(Math.floor(s.turnsPlayed / 2) + 1, ctx.settings().rounds),
        rounds: ctx.settings().rounds,
      };
    },
  };
}

module.exports = {
  id: 'headsUp',
  name: 'Heads Up',
  emoji: '🙆',
  tagline: 'Describe the word without saying it, or any of the banned close words.',
  howTo: [
    'Players split into two teams. Teams take turns, and the clue-giver rotates.',
    'The clue-giver sees a word plus banned “close” words. Describe it without saying any of them!',
    'Your team shouts guesses. The game master (umpire) sees the card and taps ✅ Got it (+1) or ❌ Foul (−1) for a banned word.',
    'The clue-giver can ⏭ Skip a card. The highest team score wins. The game master gives the points.',
  ],
  minPlayers: 4,
  settingsSchema,
  createOffline: require('./offline/headsUp').create,
  offlineHowTo: [
    'Everyone sees which team is up and who gives the clues.',
    'The game master taps Start and shows the word and its banned close words to the clue-giver. The timer starts.',
    'The team guesses out loud. When time is up, the game master marks whether they got it.',
    'Everyone then sees the result and the totals, and the next team plays.',
  ],
  checkData: (data) => (data.headsUp.length ? null : 'No Heads Up cards loaded: add some to server/data/headsUpWords.json'),
  create,
};
