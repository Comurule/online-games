'use strict';

/**
 * Tests the Vercel request path (server/vercel/service.js) without Redis or sockets:
 * STORE=memory and PUBLISH=memory swap in in-process fakes.
 *   npm run test:vercel
 */

process.env.STORE = 'memory';
process.env.PUBLISH = 'memory';

const { rpc, config } = require('../server/vercel/service');
const { getPublisher } = require('../server/vercel/publish');
const { getStore } = require('../server/vercel/store');

let passed = 0;
let failed = 0;
function ok(cond, label) {
  if (cond) {
    passed++;
    if (process.env.VERBOSE) console.log('  ✓', label);
  } else {
    failed++;
    console.log('  ✗', label);
  }
}

const id = (n) => `player-${n}-0123456789`;
const call = (playerId, event, payload, code) =>
  rpc({ event, payload: payload || {}, code, playerId }).catch((err) => ({ ok: false, error: err.message, status: err.status }));

async function main() {
  const pub = getPublisher();
  const store = getStore();

  ok(config().transport === 'socket' && config().serverless && config().socketPath === '/api/socket/socket.io' && config().catalog.length === 6, 'config: Socket.IO on /api/socket + 6 games');

  // ----- no Redis → no rooms: the page offers GM-only mode only -----
  {
    const saved = { STORE: process.env.STORE, REDIS_URL: process.env.REDIS_URL, KV_URL: process.env.KV_URL };
    delete process.env.STORE;
    delete process.env.REDIS_URL;
    delete process.env.KV_URL;
    const off = config();
    ok(off.transport === 'none' && off.reason && off.catalog.length === 6 && !off.socketPath, 'no Redis: config says rooms are off (GM only)');
    process.env.REDIS_URL = 'redis://example:6379';
    ok(config().transport === 'socket', 'with REDIS_URL: rooms are on');
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  // ----- create / join -----
  const GM = id('gm');
  const created = await call(GM, 'create', { name: 'Gina' });
  ok(created.ok && /^[A-Z]{4}$/.test(created.code), 'room created');
  ok(created.state && created.state.you === GM && created.state.hostId === GM, 'create returns the GM view');
  const code = created.code;

  const names = ['Ada', 'Ben', 'Cy', 'Di'];
  const P = names.map((n, i) => id(i));
  for (let i = 0; i < P.length; i++) {
    const r = await call(P[i], 'join', { name: names[i], code });
    ok(r.ok && r.state.you === P[i], `${names[i]} joined`);
  }
  ok(!(await call(id('x'), 'join', { name: 'Zed', code: 'QQQQ' })).ok, 'unknown room code rejected');
  ok((await call(id('x'), 'join', { name: 'Zed', code: 'QQQQ' })).status === 404, '…with 404');
  ok((await call(id('y'), 'start', {}, code)).status === 403, 'outsider cannot act in the room');
  ok((await call('bad id!', 'heartbeat', {}, code)).status === 400, 'bad player id rejected');
  ok((await call(GM, 'nope', {}, code)).status === 400, 'unknown event rejected');

  // ----- publishing: every message goes only to its own player -----
  pub.sent.length = 0;
  await call(GM, 'selectGame', { gameId: 'spy' }, code);
  const sel = pub.sent.filter((m) => m.name === 'state');
  ok(sel.length === 5, 'a change publishes to all 5 online players');
  ok(sel.every((m) => m.data.you === m.playerId && m.channel === `wgh:${code}:${m.playerId}`), 'each player gets only their own view');

  pub.sent.length = 0;
  ok((await call(GM, 'start', {}, code)).ok, 'spy started');
  const views = {};
  for (const m of pub.sent) if (m.name === 'state') views[m.playerId] = m.data;
  const spyIds = P.filter((p) => views[p].game.isSpy);
  ok(spyIds.length === 1, 'exactly one spy');
  const word = views[GM].game.word;
  ok(word && views[GM].game.spyName, 'GM sees the word and the spy');
  ok(views[spyIds[0]].game.word === null, 'spy does not get the word');
  ok(!JSON.stringify(views[spyIds[0]]).toLowerCase().includes(`"${word.toLowerCase()}"`), 'the word appears nowhere in the spy’s message');
  ok(P.every((p) => views[p].game.spyName === undefined), 'players never get the spy’s name');
  ok(P.filter((p) => p !== spyIds[0]).every((p) => views[p].game.word === word), 'civilians get the word');
  ok(views[GM].rev > created.state.rev, 'rev increases');
  await call(GM, 'control', { op: 'lobby' }, code);

  // ----- timers: a client "tick" applies an expired countdown, early ticks do nothing -----
  await call(GM, 'setSetting', { gameId: 'lastLetter', key: 'turnSeconds', value: 30 }, code);
  await call(GM, 'selectGame', { gameId: 'lastLetter' }, code);
  let r = await call(GM, 'start', {}, code);
  ok(r.ok && r.state.game.id === 'lastLetter', 'last letter started');
  const alive = (s) => s.game.order.filter((o) => o.alive).length;
  const before = alive(r.state);
  r = await call(P[0], 'tick', {}, code);
  ok(r.ok && alive(r.state) === before, 'early tick changes nothing');
  // Pretend 30 s passed: move the stored deadline into the past.
  const doc = await store.getRoom(code);
  doc.timer.deadline = Date.now() - 10;
  await store.saveRoom(doc);
  pub.sent.length = 0;
  r = await call(P[1], 'tick', {}, code);
  ok(r.ok && alive(r.state) === before - 1, 'tick after the deadline eliminates the slow player');
  ok(pub.sent.filter((m) => m.name === 'state').length === 5, 'everyone is told');
  r = await call(P[2], 'tick', {}, code);
  ok(alive(r.state) === before - 1, 'duplicate tick does nothing more');
  ok(r.state.game.timer.deadline > Date.now(), 'next turn has a fresh deadline');
  await call(GM, 'control', { op: 'lobby' }, code);

  // ----- presence -----
  r = await call(P[3], 'bye', {}, code);
  ok(r.ok, 'bye accepted');
  let gmView = (await call(GM, 'heartbeat', {}, code)).state;
  ok(gmView.players.find((p) => p.id === P[3]).connected === false, 'bye shows the player offline');
  pub.sent.length = 0;
  r = await call(P[3], 'heartbeat', {}, code);
  ok(r.ok && r.state.you === P[3], 'heartbeat returns own view');
  ok(pub.sent.some((m) => m.playerId === GM && m.data.players.find((p) => p.id === P[3]).connected), 'coming back is published to others');
  pub.sent.length = 0;
  await call(P[3], 'heartbeat', {}, code);
  ok(pub.sent.length === 0, 'a routine heartbeat publishes nothing');
  ok((await call(id('z'), 'heartbeat', {}, code)).status === 404, 'heartbeat from a non-member is 404');

  // Offline players are not published to.
  await call(P[2], 'bye', {}, code);
  pub.sent.length = 0;
  await call(GM, 'selectGame', { gameId: 'hotSeat' }, code);
  ok(!pub.sent.some((m) => m.playerId === P[2]), 'offline players get no pushes');
  ok((await call(P[2], 'resume', {}, code)).ok, 'resume after being away');

  // ----- concurrency: the lock serialises simultaneous changes -----
  const results = await Promise.all(Array.from({ length: 10 }, () => call(GM, 'award', { playerId: P[0], points: 1 }, code)));
  ok(results.every((x) => x.ok), '10 simultaneous awards accepted');
  gmView = (await call(GM, 'heartbeat', {}, code)).state;
  ok(gmView.players.find((p) => p.id === P[0]).score === 10, 'no award lost (score 10)');

  // ----- kick / leave -----
  pub.sent.length = 0;
  ok((await call(GM, 'kick', { playerId: P[3] }, code)).ok, 'GM kicks Di');
  ok(pub.sent.some((m) => m.playerId === P[3] && m.name === 'kicked'), 'kicked player is told');
  ok((await call(P[3], 'heartbeat', {}, code)).status === 404, 'kicked player is out');
  r = await call(P[1], 'leave', {}, code);
  ok(r.ok && r.state === undefined, 'leave ok');
  gmView = (await call(GM, 'heartbeat', {}, code)).state;
  ok(!gmView.players.some((p) => p.id === P[1]), 'left player is gone');

  // ----- offline mode via the same path -----
  ok((await call(GM, 'setMode', { mode: 'offline' }, code)).ok, 'offline mode on');
  ok(!(await call(P[0], 'setMode', { mode: 'online' }, code)).ok, 'players cannot change mode');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
