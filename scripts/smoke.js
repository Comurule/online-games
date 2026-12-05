'use strict';

/**
 * End-to-end smoke test: starts the server, connects a game master (umpire)
 * and 4 players, and plays through every game, checking rules, timers, who
 * sees what, umpire powers and GM scoring.
 *   npm run smoke
 *
 * SETUP=vercel runs the same checks against the Vercel setup instead: two server
 * processes (standing in for two Vercel function instances) sharing one Redis
 * (REDIS_URL, default redis://127.0.0.1:6379), with players split between them.
 * Clients then act like the browser does there: they send "tick" when a countdown ends.
 *   SETUP=vercel npm run smoke
 */

const { spawn } = require('child_process');
const path = require('path');
const assert = require('assert');
const { io } = require('socket.io-client');

const VERCEL = process.env.SETUP === 'vercel';
const PORT = 3000 + Math.floor(Math.random() * 1000) + 1000;
const PORTS = VERCEL ? [PORT, PORT + 1] : [PORT];
const SOCKET_PATH = VERCEL ? '/api/socket/socket.io' : '/socket.io';
let clientCount = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
function ok(cond, msg) {
  if (process.env.VERBOSE) console.log('  ✓', msg);
  assert.ok(cond, msg);
  passed++;
}

function client(name) {
  const c = { name, id: `${name}-${Math.random().toString(36).slice(2, 12)}`, state: null };
  const port = PORTS[clientCount++ % PORTS.length]; // spread players over the "instances"
  c.socket = io(`http://localhost:${port}`, { path: SOCKET_PATH, transports: ['websocket'], forceNew: true });
  const apply = (s) => {
    if (s && (!c.state || c.state.code !== s.code || s.rev >= c.state.rev)) {
      c.state = s;
      c.offset = s.serverNow - Date.now();
    }
  };
  c.socket.on('state', apply);
  if (VERCEL) {
    // No server timers on Vercel: like the browser, send "tick" once a deadline has passed.
    let sentFor = null;
    let sentAt = 0;
    c.ticker = setInterval(() => {
      const t = c.state && c.state.game && c.state.game.timer;
      if (!t || !t.active || t.off || t.paused || !t.deadline) return;
      const now = Date.now();
      if (now + (c.offset || 0) < t.deadline) return;
      if (sentFor === t.deadline && now - sentAt < 1000) return;
      sentFor = t.deadline;
      sentAt = now;
      c.emit('tick');
    }, 50);
  }
  c.emit = (event, payload) =>
    new Promise((res) =>
      c.socket.timeout(4000).emit(event, payload || {}, (err, r) => {
        if (err) {
          console.error(`  (no reply to ${name}.${event} ${JSON.stringify(payload || {})})`);
          return res({ ok: false, error: 'timeout' });
        }
        if (r && r.ok && r.state) apply(r.state);
        res(r);
      })
    );
  c.act = (payload) => c.emit('action', payload);
  c.g = () => c.state && c.state.game;
  c.score = () => c.state.players.find((p) => p.id === c.id).score;
  return c;
}

async function waitFor(fn, label, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if (fn()) return;
    } catch (_) {
      /* not yet */
    }
    await sleep(20);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function main() {
  const env = VERCEL
    ? { IS_GCP: 'false', REDIS_URL: process.env.REDIS_URL || 'redis://127.0.0.1:6379', STORE: '', PUBLISH: '' }
    : { IS_GCP: 'true' };
  const servers = PORTS.map((port) =>
    spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
      env: { ...process.env, ...env, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'inherit'],
    })
  );
  await Promise.all(servers.map((sv) => new Promise((resolve) => sv.stdout.on('data', (d) => String(d).includes('listening') && resolve()))));
  const server = { kill: () => servers.forEach((sv) => sv.kill()) };

  const GM = client('Gem');
  const players = ['Ada', 'Bo', 'Cy', 'Di'].map(client);
  const [B, C, D, E] = players;
  const everyone = [GM, ...players];
  const byId = (id) => players.find((p) => p.id === id);
  const scoreOf = (p) => GM.state.players.find((x) => x.id === p.id).score;
  // Wait until these phones have the GM's latest view (updates can reach phones a few ms apart).
  const sync = (group) => waitFor(() => group.every((p) => p.state && p.state.rev >= GM.state.rev), 'views in sync');
  try {
    // ---------- room ----------
    const created = await GM.emit('create', { name: 'Gem', playerId: GM.id });
    ok(created.ok && /^[A-Z]{4}$/.test(created.code), 'room created');
    const code = created.code;
    ok((await B.emit('join', { code, name: 'Ada', playerId: B.id })).ok, 'first player joined');
    await GM.emit('selectGame', { gameId: 'spy' });
    ok(!(await GM.emit('start')).ok, 'spy cannot start with only 1 player (GM does not count)');
    for (const p of [C, D, E]) ok((await p.emit('join', { code, name: p.name, playerId: p.id })).ok, `${p.name} joined`);
    const dupe = client('Dupe');
    ok(!(await dupe.emit('join', { code, name: 'ada', playerId: dupe.id })).ok, 'duplicate name of an online player rejected');
    dupe.socket.close();
    const lost = client('Lost');
    ok(!(await lost.emit('join', { code: 'ZZZZ', name: 'Lost', playerId: lost.id })).ok, 'unknown room code rejected');
    lost.socket.close();
    await waitFor(() => GM.state.players.length === 5, '5 people');
    ok(GM.state.isHost && !B.state.isHost, 'creator is the game master');

    // ---------- GM scoring ----------
    ok((await GM.emit('award', { playerId: B.id, points: 2 })).ok, 'GM gives points');
    await waitFor(() => B.score() === 2 && B.state.awards.some((a) => a.name === 'Ada' && a.points === 2), 'award visible to players');
    ok((await GM.emit('award', { playerId: B.id, points: -1 })).ok, 'GM takes points');
    await waitFor(() => B.score() === 1, 'score back to 1');
    ok(!(await B.emit('award', { playerId: C.id, points: 1 })).ok, 'players cannot give points');
    ok(!(await GM.emit('award', { playerId: GM.id, points: 1 })).ok, 'GM cannot score themselves');

    // ---------- settings ----------
    ok(!(await B.emit('setSetting', { gameId: 'lastLetter', key: 'turnSeconds', value: 10 })).ok, 'non-GM cannot change timers');
    ok(!(await GM.emit('setSetting', { gameId: 'lastLetter', key: 'turnSeconds', value: 999 })).ok, 'out-of-range timer rejected');
    ok((await GM.emit('setSetting', { gameId: 'lastLetter', key: 'turnSeconds', value: null })).ok, 'timer can be Off');
    await waitFor(() => B.state.settings.lastLetter.turnSeconds === null, 'Off visible to players');
    ok((await GM.emit('setSetting', { gameId: 'lastLetter', key: 'turnSeconds', value: 2 })).ok, 'timer set to 2s');

    // ---------- Last Letter ----------
    await GM.emit('selectGame', { gameId: 'lastLetter' });
    ok((await GM.emit('start')).ok, 'last letter started');
    await waitFor(() => everyone.every((p) => p.g() && p.g().id === 'lastLetter'), 'everyone in last letter');
    ok(!GM.g().inGame && GM.g().isGm && !GM.g().order.some((o) => o.id === GM.id), 'GM is not a player');
    ok(!(await GM.act({ type: 'word', word: 'apple' })).ok, 'GM cannot play a word');
    let cur = byId(GM.g().currentId);
    ok((await cur.act({ type: 'word', word: 'elephant' })).ok, 'first word accepted');
    await waitFor(() => GM.g().letter === 't', 'letter is t');
    cur = byId(GM.g().currentId);
    ok(/start with/i.test((await cur.act({ type: 'word', word: 'rabbit' })).rejected || ''), 'wrong first letter rejected');
    ok(/dictionary/.test((await cur.act({ type: 'word', word: 'tqzzx' })).rejected || ''), 'non-dictionary word rejected');
    ok((await cur.act({ type: 'word', word: 'tiger' })).ok, 'tiger accepted');
    await waitFor(() => GM.g().letter === 'r', 'letter is r');
    const tigerBy = cur;
    // Umpire rejects "tiger": its player is out and the letter goes back to t.
    ok(!(await B.act({ type: 'rejectLast' })).ok, 'players cannot reject words');
    ok((await GM.act({ type: 'rejectLast' })).ok, 'GM rejects the last word');
    await waitFor(() => GM.g().letter === 't' && !GM.g().order.find((o) => o.id === tigerBy.id).alive, 'tiger undone');
    ok(GM.g().wordCount === 1, 'rejected word removed from the chain');
    ok(GM.g().suggestions.some((x) => /elephant/.test(x.label)), 'GM gets a per-turn scoring suggestion');
    // Let the 2s timer knock someone out.
    const before = GM.g().order.filter((o) => o.alive).length;
    await waitFor(() => GM.g().order.filter((o) => o.alive).length === before - 1, 'timeout elimination', 4000);
    ok(true, 'timer eliminated the slow player');
    ok((await GM.emit('control', { op: 'pause' })).ok, 'pause');
    await waitFor(() => B.g().timer.paused, 'paused visible');
    ok((await GM.emit('control', { op: 'extend' })).ok, '+10s');
    await waitFor(() => B.g().timer.remainingMs > 10000, 'extended');
    ok(!(await B.emit('control', { op: 'resume' })).ok, 'non-GM cannot resume');
    ok((await GM.emit('control', { op: 'resume' })).ok, 'resume');
    while (GM.g().phase !== 'over') {
      await GM.emit('control', { op: 'advance' });
      await sleep(30);
    }
    ok(GM.g().winner, `last letter winner: ${GM.g().winner}`);
    ok(GM.g().suggestions.find((x) => x.id === 'll-winner'), 'winner suggestion offered');
    const winner = players.find((p) => p.name === GM.g().winner);
    const wBefore = scoreOf(winner);
    ok((await GM.emit('applySuggestion', { id: 'll-winner' })).ok, 'GM applies the winner suggestion');
    await waitFor(() => scoreOf(winner) === wBefore + 3, 'winner +3');
    ok(!(await GM.emit('applySuggestion', { id: 'll-winner' })).ok, 'a suggestion can only be applied once');
    ok(!(await GM.emit('makeHost', { playerId: B.id })).ok, 'cannot hand over GM mid-game');
    ok((await GM.emit('control', { op: 'lobby' })).ok, 'back to lobby');
    await waitFor(() => GM.state.game === null, 'lobby');

    // ---------- Spy ----------
    await GM.emit('selectGame', { gameId: 'spy' });
    ok((await GM.emit('start')).ok, 'spy started');
    await waitFor(() => everyone.every((p) => p.g() && p.g().id === 'spy'), 'everyone in spy');
    const spies = players.filter((p) => p.g().isSpy);
    ok(spies.length === 1 && !GM.g().isSpy, 'exactly one spy, never the GM');
    const spy = spies[0];
    ok(spy.g().word === null && spy.g().category, 'spy sees category but not the word');
    const civ = players.filter((p) => p !== spy);
    const secret = civ[0].g().word;
    ok(civ.every((p) => p.g().word === secret), 'everyone else sees the same word');
    ok(GM.g().word === secret && GM.g().spyName === spy.name, 'GM sees the word and who the spy is');
    ok(players.every((p) => p.g().spyName === undefined), 'players are never sent the spy’s name');
    cur = byId(GM.g().currentId);
    ok((await cur.act({ type: 'clue', text: 'hint' })).ok, 'clue given');
    ok((await GM.act({ type: 'callVote' })).ok, 'GM can call the vote');
    await waitFor(() => GM.g().phase === 'voting', 'voting');
    ok(!(await GM.act({ type: 'vote', target: spy.id })).ok, 'GM does not vote');
    for (const p of civ) await p.act({ type: 'vote', target: spy.id });
    await spy.act({ type: 'vote', target: civ[0].id });
    await waitFor(() => GM.g().phase === 'spyGuess', 'spy caught → guess phase');
    ok(spy.g().word === null, 'spy still cannot see the word while guessing');
    await spy.act({ type: 'guess', word: secret });
    await waitFor(() => GM.g().guess === secret && GM.g().guessMatches === true, 'GM sees the guess + match hint');
    ok(GM.g().phase === 'spyGuess', 'game waits for the umpire');
    ok(!(await spy.act({ type: 'judgeGuess', correct: true })).ok, 'players cannot judge');
    ok((await GM.act({ type: 'judgeGuess', correct: false })).ok, 'GM rules the guess wrong');
    await waitFor(() => GM.g().phase === 'over', 'spy over');
    ok(GM.g().outcome.winner === 'group', 'GM ruling → group wins');
    const civBefore = civ.map(scoreOf);
    const spyBefore = scoreOf(spy);
    ok((await GM.emit('applySuggestion', { id: 'spy-group' })).ok, 'apply group-win points');
    await waitFor(() => civ.every((p, i) => scoreOf(p) === civBefore[i] + 1), 'non-spies +1');
    ok(scoreOf(spy) === spyBefore, 'spy got nothing');
    await GM.emit('control', { op: 'lobby' });

    // ---------- Who Said That? ----------
    await GM.emit('selectGame', { gameId: 'whoSaidThat' });
    ok((await GM.emit('start')).ok, 'who said that started');
    await waitFor(() => everyone.every((p) => p.g() && p.g().phase === 'writing'), 'writing');
    ok(!(await GM.act({ type: 'submit', text: 'GM secret' })).ok, 'GM does not write a confession');
    for (const p of players) ok((await p.act({ type: 'submit', text: `${p.name} once ate a whole cake` })).ok, `${p.name} submitted`);
    await waitFor(() => GM.g().phase === 'voting', 'confession voting');
    ok(!JSON.stringify(B.state).includes('gmAuthor'), 'authors never sent to players');
    let rounds = 0;
    while (GM.g().phase !== 'over' && rounds < 10) {
      await waitFor(() => GM.g().phase === 'voting', 'voting round');
      const author = players.find((p) => GM.g().text.startsWith(p.name));
      ok(GM.g().gmAuthor === author.name, 'GM sees the author while players vote');
      ok(!GM.g().candidates.some((c) => c.id === GM.id), 'GM is not a suspect');
      for (const p of players) await p.act({ type: 'vote', target: p === author ? players.find((x) => x !== author).id : author.id });
      await waitFor(() => GM.g().phase === 'reveal', 'reveal');
      ok(GM.g().reveal.author === author.name && GM.g().suggestions.length >= 1, 'reveal + scoring suggestions');
      await GM.act({ type: 'next' });
      await sleep(30);
      rounds++;
    }
    ok(GM.g().phase === 'over' && rounds === 4, 'all 4 confessions played');
    await GM.emit('control', { op: 'lobby' });

    // ---------- Heads Up ----------
    await GM.emit('setSetting', { gameId: 'headsUp', key: 'rounds', value: 1 });
    await GM.emit('selectGame', { gameId: 'headsUp' });
    ok((await GM.emit('start')).ok, 'heads up started with 4 players + GM');
    await waitFor(() => everyone.every((p) => p.g() && p.g().id === 'headsUp'), 'heads up');
    ok(GM.g().teams.every((t) => t.members.length === 2 && !t.members.some((m) => m.id === GM.id)), 'two teams of 2, GM in neither');
    let giver = byId(GM.g().giverId);
    ok((await giver.act({ type: 'startTurn' })).ok, 'giver starts turn');
    await waitFor(() => GM.g().phase === 'turn', 'turn running');
    const gTeam = giver.g().myTeam;
    const mates = players.filter((p) => p !== giver && p.g().myTeam === gTeam);
    const opp = players.filter((p) => p.g().myTeam !== gTeam);
    ok(giver.g().card && GM.g().card && GM.g().card.word === giver.g().card.word, 'giver and GM see the card');
    ok(mates.every((p) => p.g().card === null && p.g().guessing), 'guessing team cannot see the card');
    ok(opp.every((p) => p.g().card === null), 'other team cannot see the card');
    ok(!(await giver.act({ type: 'got' })).ok, 'giver cannot mark their own guesses');
    ok((await GM.act({ type: 'got' })).ok, 'GM marks a correct guess');
    ok((await GM.act({ type: 'got' })).ok, 'GM marks another');
    ok((await GM.act({ type: 'foul' })).ok, 'GM calls a foul');
    ok((await giver.act({ type: 'skip' })).ok, 'giver can skip a card');
    await waitFor(() => GM.g().teams[gTeam].score === 1, 'score 2 - 1 foul = 1');
    await giver.act({ type: 'endTurn' });
    await waitFor(() => GM.g().phase === 'ready' && GM.g().lastTurn, 'next team ready');
    ok(GM.g().suggestions.some((x) => /last turn/.test(x.label)), 'end-of-turn scoring suggestion');
    giver = byId(GM.g().giverId);
    await giver.act({ type: 'startTurn' });
    await GM.emit('control', { op: 'advance' });
    await waitFor(() => GM.g().phase === 'over', 'heads up over after 1 round');
    ok(true, 'heads up finished');
    await GM.emit('control', { op: 'lobby' });

    // ---------- Hot Seat ----------
    await GM.emit('setSetting', { gameId: 'hotSeat', key: 'seatSeconds', value: 60 });
    await GM.emit('selectGame', { gameId: 'hotSeat' });
    ok((await GM.emit('start')).ok, 'hot seat started');
    await waitFor(() => everyone.every((p) => p.g() && p.g().id === 'hotSeat'), 'hot seat');
    ok(GM.g().progress.total === 4, 'only the 4 players take the seat');
    const seated = byId(GM.g().seatedId);
    await seated.act({ type: 'startSeat' });
    await waitFor(() => GM.g().phase === 'seat', 'seat running');
    ok(players.filter((p) => p !== seated).every((p) => p.g().suggestion) && seated.g().suggestion === null, 'askers get question ideas');
    await sleep(300);
    const asker = players.find((p) => p !== seated);
    ok(!(await asker.act({ type: 'forceChallenge' })).ok, 'players cannot force a challenge');
    ok((await GM.act({ type: 'forceChallenge' })).ok, 'GM forces a challenge');
    await waitFor(() => GM.g().phase === 'challenge' && GM.g().forced, 'forced challenge');
    await seated.act({ type: 'challengeDone' });
    await waitFor(() => GM.g().phase === 'seat', 'back in seat');
    ok(GM.g().timer.remainingMs <= 60000 && GM.g().timer.remainingMs > 55000, 'seat timer resumed where it left off');
    ok(GM.g().suggestions.some((x) => /challenge/.test(x.label)), 'challenge scoring suggestion');
    for (let i = 0; i < 12 && GM.g().phase !== 'over'; i++) {
      await GM.emit('control', { op: 'advance' });
      await sleep(30);
    }
    ok(GM.g().phase === 'over' && GM.g().taken.length === 1, 'hot seat finished with challenge count');
    await GM.emit('control', { op: 'lobby' });

    // ---------- One-Word Story ----------
    await GM.emit('selectGame', { gameId: 'oneWordStory' });
    ok((await GM.emit('start')).ok, 'story started');
    await waitFor(() => everyone.every((p) => p.g() && p.g().id === 'oneWordStory'), 'story');
    const words = ['Yesterday', 'I', 'accidentally', 'married', 'my', 'landlord.'];
    for (const w of words) {
      const p = byId(GM.g().currentId);
      ok(p, 'it is never the GM’s turn');
      const r = await p.act({ type: 'word', word: w });
      ok(r.ok && !r.rejected, `word "${w}"`);
      await waitFor(() => GM.g().words[GM.g().words.length - 1].word === w, 'word added');
    }
    ok((await byId(GM.g().currentId).act({ type: 'word', word: 'two words' })).rejected, 'two words rejected');
    await GM.act({ type: 'theEnd' });
    await waitFor(() => GM.g().phase === 'ended', 'story ended');
    ok(GM.g().stories[0].text === words.join(' '), 'story text kept');
    ok(!(await GM.act({ type: 'openVoting' })).ok, 'need 2 stories to vote');
    await GM.act({ type: 'newStory' });
    await waitFor(() => GM.g().phase === 'writing', 'second story');
    await byId(GM.g().currentId).act({ type: 'word', word: 'Once' });
    await GM.act({ type: 'theEnd' });
    await GM.act({ type: 'openVoting' });
    await waitFor(() => GM.g().phase === 'voting', 'story voting');
    ok(!(await GM.act({ type: 'vote', story: 0 })).ok, 'GM does not vote');
    for (const p of players) await p.act({ type: 'vote', story: 0 });
    await waitFor(() => GM.g().phase === 'results', 'story results');
    ok(GM.g().result.winners[0] === 0 && GM.g().suggestions.length === 1, 'story #1 wins + suggestion');

    // ---------- reconnect ----------
    const scoreBefore = scoreOf(B);
    B.socket.close();
    await waitFor(() => !GM.state.players.find((p) => p.id === B.id).connected, 'B offline');
    const B2 = client('Ada');
    B2.id = B.id;
    ok((await B2.emit('resume', { code, playerId: B.id })).ok, 'B resumed with same id');
    await waitFor(() => B2.state && B2.state.you === B.id && B2.g().id === 'oneWordStory', 'B back in game');
    ok(B2.state.players.find((p) => p.id === B.id).score === scoreBefore, 'score kept after reconnect');
    B2.socket.close();
    await waitFor(() => !GM.state.players.find((p) => p.id === B.id).connected, 'B offline again');
    const B3 = client('Ada');
    const reclaim = await B3.emit('join', { code, name: 'Ada', playerId: B3.id });
    ok(reclaim.ok && reclaim.playerId === B.id, 'joining with the same name reclaims the offline seat');
    B3.socket.close();

    // ================= OFFLINE MODE =================
    ok(!(await GM.emit('setMode', { mode: 'offline' })).ok, 'mode cannot change during a game');
    await GM.emit('control', { op: 'lobby' });
    await waitFor(() => GM.state.game === null, 'lobby before offline');
    ok(!(await C.emit('setMode', { mode: 'offline' })).ok, 'only the GM switches mode');
    ok((await GM.emit('setMode', { mode: 'offline' })).ok, 'GM switches to offline');
    await waitFor(() => [C, D, E].every((p) => p.state.mode === 'offline'), 'players see offline mode');
    // B's socket was closed above: reattach Ada so all 4 players are online.
    const Ada = client('Ada');
    Ada.id = B.id;
    ok((await Ada.emit('resume', { code, playerId: B.id })).ok, 'Ada back for offline games');
    const off = [Ada, C, D, E];
    const offById = (id) => off.find((p) => p.id === id);
    const offEveryone = [GM, ...off];
    everyone.push(Ada);

    // ---------- offline Heads Up ----------
    await GM.emit('setSetting', { gameId: 'headsUp', key: 'rounds', value: 1 });
    await GM.emit('setSetting', { gameId: 'headsUp', key: 'pointsPerRound', value: 2 });
    await GM.emit('setSetting', { gameId: 'headsUp', key: 'roundSeconds', value: 15 });
    await GM.emit('selectGame', { gameId: 'headsUp' });
    ok((await GM.emit('start')).ok, 'offline heads up started');
    await waitFor(() => offEveryone.every((p) => p.g() && p.g().id === 'headsUp' && p.g().offline), 'offline heads up');
    ok(off.every((p) => p.g().phase === 'ready' && p.g().teamName === GM.g().teamName), 'everyone sees which team is up');
    const firstTeam = GM.g().teamName;
    const giverP = off.find((p) => p.g().isGiver);
    ok(!(await giverP.act({ type: 'startTurn' })).ok, 'players cannot start in offline mode');
    ok((await GM.act({ type: 'startTurn' })).ok, 'GM starts the turn');
    await waitFor(() => GM.g().phase === 'turn' && GM.g().card, 'turn with card for GM');
    const hidden = GM.g().card.word;
    ok(off.every((p) => p.g().card === null && !JSON.stringify(p.state).includes(hidden)), 'phones never get the word during the turn');
    ok(GM.g().timer.deadline, 'timer running');
    await GM.act({ type: 'endTurn' });
    await waitFor(() => GM.g().phase === 'judging', 'judging');
    ok(off.every((p) => !JSON.stringify(p.state).includes(hidden) && p.g().last === null), 'no result shown before the GM scores');
    ok(!(await Ada.act({ type: 'judge', got: true })).ok, 'players cannot judge');
    ok((await GM.act({ type: 'judge', got: true })).ok, 'GM marks Got it');
    await waitFor(() => off.every((p) => p.g().phase === 'result' && p.g().last && p.g().last.word === hidden), 'everyone sees the result + word');
    const t0 = GM.g().teams.find((t) => t.name === firstTeam);
    ok(t0.score === 2, 'Got it adds pointsPerRound (2) to the team');
    ok(GM.g().suggestions.some((x) => x.label.includes(firstTeam)), 'team points suggestion');
    await GM.act({ type: 'next' });
    await waitFor(() => GM.g().phase === 'ready' && GM.g().teamName !== firstTeam, 'other team is up');
    ok(true, 'teams alternate');
    await GM.act({ type: 'startTurn' });
    await GM.emit('control', { op: 'advance' }); // end turn
    await waitFor(() => GM.g().phase === 'judging', 'judging 2');
    await GM.act({ type: 'judge', got: false });
    await waitFor(() => off.every((p) => p.g().phase === 'result' && p.g().last.got === false), 'missed shown');
    ok(GM.g().teams.find((t) => t.name !== firstTeam).score === 0, 'missed scores 0');
    await GM.act({ type: 'next' });
    await waitFor(() => off.every((p) => p.g().phase === 'over'), 'heads up over after 1 round each');
    ok(true, 'offline heads up finished with totals');
    await GM.emit('control', { op: 'lobby' });

    // ---------- offline Spy ----------
    await GM.emit('selectGame', { gameId: 'spy' });
    await GM.emit('setSetting', { gameId: 'spy', key: 'clueRounds', value: 1 });
    ok((await GM.emit('start')).ok, 'offline spy started');
    await waitFor(() => offEveryone.every((p) => p.g() && p.g().id === 'spy'), 'offline spy');
    const ospy = off.find((p) => p.g().isSpy);
    const ocivs = off.filter((p) => p !== ospy);
    ok(ospy.g().word === null && ocivs.every((p) => p.g().word === GM.g().word), 'phones still show each role');
    ok(!(await ocivs[0].act({ type: 'voteNow' })).ok, 'players cannot run the spy game');
    for (let i = 0; i < 4; i++) await GM.act({ type: 'next' });
    await waitFor(() => GM.g().phase === 'voting', 'voting after one lap of clues');
    ok((await GM.act({ type: 'voteOut', target: ocivs[0].id })).ok, 'GM records a wrong vote-out');
    await waitFor(() => GM.g().phase === 'notSpy' && ocivs[0].g().isOut, 'not the spy: player is out');
    ok(off.every((p) => p.g().lastOut === ocivs[0].name), 'everyone sees who was NOT the spy');
    await GM.act({ type: 'continue' });
    await waitFor(() => GM.g().phase === 'clues' && GM.g().order.length === 3, 'new clue cycle without them');
    ok(!GM.g().order.some((o) => o.id === ocivs[0].id), 'eliminated player has no more turns');
    await GM.act({ type: 'voteNow' });
    await GM.act({ type: 'voteOut', target: ospy.id });
    await waitFor(() => GM.g().phase === 'over' && GM.g().outcome.winner === 'group', 'spy caught → group wins');
    await waitFor(() => off.every((p) => p.g().outcome && p.g().outcome.spyName === ospy.name), 'everyone sees the spy at the end');
    ok(true, 'everyone sees the spy at the end');
    ok(GM.g().suggestions.some((x) => x.id === 'spyo-group'), 'group-win suggestion');
    // Spy wins when only 2 are left
    await GM.emit('control', { op: 'again' });
    await waitFor(() => GM.g().phase === 'clues' && GM.g().cycle === 1, 'spy again');
    await sync(off);
    const spy2 = off.find((p) => p.g().isSpy);
    const civ2 = off.filter((p) => p !== spy2);
    await GM.act({ type: 'voteNow' });
    await GM.act({ type: 'voteOut', target: civ2[0].id });
    await GM.act({ type: 'continue' });
    await GM.act({ type: 'voteNow' });
    await GM.act({ type: 'voteOut', target: civ2[1].id });
    await waitFor(() => GM.g().phase === 'over' && GM.g().outcome.winner === 'spy', 'spy wins at 2 left');
    ok(true, 'spy wins when only 2 players remain');
    await GM.emit('control', { op: 'lobby' });

    // ---------- offline Who Said That? ----------
    await GM.emit('selectGame', { gameId: 'whoSaidThat' });
    ok((await GM.emit('start')).ok, 'offline who said that started');
    await waitFor(() => offEveryone.every((p) => p.g() && p.g().phase === 'writing'), 'offline writing');
    for (const p of off) ok((await p.act({ type: 'submit', text: `${p.name} sings to plants` })).ok, `${p.name} typed a confession offline`);
    await waitFor(() => GM.g().phase === 'showing', 'showing');
    const shownOrder = [];
    for (let i = 0; i < 4; i++) {
      await waitFor(() => GM.g().phase === 'showing', 'showing ' + i);
      await sync(off);
      const author = off.find((p) => GM.g().text.startsWith(p.name));
      shownOrder.push(author.name);
      ok(GM.g().author === author.name, 'GM sees the author');
      ok(off.every((p) => p.g().author === null), 'players never see the author before the reveal');
      ok(!(await C.act({ type: 'vote', target: author.id })).ok, 'no phone voting offline');
      await GM.act({ type: 'reveal' });
      await waitFor(() => off.every((p) => p.g().phase === 'revealed' && p.g().author === author.name), 'author revealed to all');
      ok(GM.g().suggestions.length === 1, 'author suggestion');
      await GM.act({ type: 'next' });
    }
    await waitFor(() => GM.g().phase === 'over', 'wst over');
    ok(new Set(shownOrder).size === 4, 'all 4 confessions shown');
    await GM.emit('control', { op: 'lobby' });

    // ---------- offline Last Letter ----------
    await GM.emit('setSetting', { gameId: 'lastLetter', key: 'turnSeconds', value: 30 });
    await GM.emit('selectGame', { gameId: 'lastLetter' });
    ok((await GM.emit('start')).ok, 'offline last letter started');
    await waitFor(() => offEveryone.every((p) => p.g() && p.g().id === 'lastLetter'), 'offline last letter');
    const llCur = offById(GM.g().currentId);
    ok(!(await llCur.act({ type: 'word', word: 'apple' })).ok, 'players cannot type words offline');
    ok((await GM.act({ type: 'word', word: 'apple' })).ok, 'GM types the spoken word');
    await waitFor(() => GM.g().letter === 'e' && GM.g().words[0].name === llCur.name, 'word credited to the current player');
    ok(/start with/i.test((await GM.act({ type: 'word', word: 'zebra' })).rejected || ''), 'GM-typed word is validated');
    const outP = GM.g().currentId;
    await GM.act({ type: 'out' });
    await waitFor(() => !GM.g().order.find((o) => o.id === outP).alive, 'GM knocks the player out');
    ok(true, 'offline out works');
    await GM.emit('control', { op: 'lobby' });

    // ---------- offline One-Word Story ----------
    await GM.emit('selectGame', { gameId: 'oneWordStory' });
    ok((await GM.emit('start')).ok, 'offline story started');
    await waitFor(() => offEveryone.every((p) => p.g() && p.g().id === 'oneWordStory'), 'offline story');
    ok(!(await offById(GM.g().currentId).act({ type: 'word', word: 'Hi' })).ok, 'players cannot type words offline');
    for (const w of ['The', 'cat', 'sang']) {
      ok((await GM.act({ type: 'word', word: w })).ok, `GM typed "${w}"`);
    }
    await waitFor(() => GM.g().words.length === 3, '3 words');
    await GM.act({ type: 'theEnd' });
    await waitFor(() => GM.g().phase === 'ended', 'story ended');
    ok((await GM.act({ type: 'pickWinner', story: 0 })).ok, 'GM crowns the funniest');
    await waitFor(() => off.every((p) => p.g().phase === 'results' && p.g().result.winners[0] === 0), 'everyone sees the winner');
    ok(GM.g().suggestions.length >= 1, 'story authors suggestion');
    await GM.emit('control', { op: 'lobby' });

    // ---------- offline Hot Seat ----------
    await GM.emit('selectGame', { gameId: 'hotSeat' });
    ok((await GM.emit('start')).ok, 'offline hot seat started');
    await waitFor(() => offEveryone.every((p) => p.g() && p.g().id === 'hotSeat'), 'offline hot seat');
    const hsSeated = offById(GM.g().seatedId);
    ok(!(await hsSeated.act({ type: 'startSeat' })).ok, 'seated player cannot start offline');
    await GM.act({ type: 'startSeat' });
    await waitFor(() => GM.g().phase === 'seat', 'seat');
    const askerP = off.find((p) => p !== hsSeated);
    const idea = askerP.g().suggestion;
    ok((await askerP.act({ type: 'newQuestion' })).ok, 'players can still refresh question ideas');
    ok(!(await hsSeated.act({ type: 'challenge' })).ok, 'seated player cannot tap challenge offline');
    ok((await GM.act({ type: 'challenge' })).ok, 'GM records a chosen challenge');
    await waitFor(() => GM.g().phase === 'challenge' && !GM.g().forced, 'challenge (not forced)');
    await GM.act({ type: 'challengeDone' });
    await waitFor(() => GM.g().phase === 'seat', 'back to seat');
    ok((await GM.act({ type: 'forceChallenge' })).ok, 'GM forces a challenge');
    await waitFor(() => GM.g().phase === 'challenge' && GM.g().forced, 'forced');
    void idea;
    await GM.emit('control', { op: 'lobby' });
    ok((await GM.emit('setMode', { mode: 'online' })).ok, 'back to online mode');

    // ---------- GM leaves mid-game ----------
    await GM.emit('selectGame', { gameId: 'hotSeat' });
    await GM.emit('start');
    await waitFor(() => C.g() && C.g().id === 'hotSeat', 'game running before GM leaves');
    await GM.emit('leave');
    await waitFor(() => C.state.hostId !== GM.id && C.state.game === null, 'game stops when the GM leaves');
    ok(true, 'new GM never sees secrets mid-game');

    console.log(`\n✅ Smoke test passed: ${passed} checks`);
  } finally {
    everyone.forEach((p) => p.socket.close());
    server.kill();
    setTimeout(() => process.exit(process.exitCode || 0), 300); // stop leftover tick timers
  }
}

main().catch((err) => {
  console.error('\n❌ Smoke test failed:', err.message);
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 200);
});
