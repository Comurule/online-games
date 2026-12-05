'use strict';

/**
 * Tests GM-only mode: loads the browser bundle (public/local/engine.js) in a sandbox,
 * like the page does, and plays through it with players added by name.
 *   npm run test:local
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { build, bundle } = require('../server/local-bundle');
const { ROOM_EVENTS } = require('../server/core/engine');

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
const throws = (fn) => {
  try {
    fn();
    return false;
  } catch (_) {
    return true;
  }
};

const data = build({ quiet: true });
const OUT = path.join(__dirname, '..', 'public', 'local');
const src = fs.readFileSync(path.join(OUT, 'engine.js'), 'utf8');
ok(src === bundle(), 'bundle matches the current server/core + server/games');

// Run the bundle the way a browser would: no require, no process, just a window.
const sandbox = { window: {}, console, Date, Math, JSON, Set, Map, Object, Array, Number, String, Boolean, Error, RegExp };
vm.runInNewContext(src, sandbox);
const E = sandbox.window.WGHEngine;
ok(E && typeof E.handle === 'function' && E.catalog().length === 6, 'bundle exposes the engine and all 6 games');

const content = JSON.parse(fs.readFileSync(path.join(OUT, 'content.json'), 'utf8'));
ok(content.spy.length === data.spy.length && content.headsUp.length === data.headsUp.length, 'content.json has the cards');
ok(fs.readFileSync(path.join(OUT, 'dictionary.txt'), 'utf8').split('\n').length === data.dictionary.size, 'dictionary.txt complete');

const gameData = { ...content, dictionary: data.dictionary };

// ----- a GM-only room -----
const GM = 'gm-local-0123456789';
const doc = E.newRoomDoc(E.randomCode(), { local: true });
ok(doc.local === true && doc.mode === 'offline', 'GM-only rooms are local and in person');
const room = new E.Room(doc, gameData, () => true);
room.join(GM, 'Gina');
const send = (pid, event, payload) => E.handle(room, pid, event, payload || {});

const names = ['Ada', 'Ben', 'Cy', 'Di'];
const ids = names.map((n) => send(GM, 'addPlayer', { name: n }).reply.playerId);
ok(ids.every(Boolean) && room.doc.order.length === 5, 'GM adds 4 players by name');
ok(throws(() => send(GM, 'addPlayer', { name: 'ada' })), 'duplicate names refused');
ok(throws(() => send(ids[0], 'addPlayer', { name: 'Zed' })), 'only the GM adds players');
ok(throws(() => send(GM, 'setMode', { mode: 'online' })), 'GM-only rooms cannot switch to online');
ok(room.viewFor(GM).local === true, 'views say local');

// ----- Spy: each player's own screen (what "hand the phone" shows) -----
send(GM, 'selectGame', { gameId: 'spy' });
send(GM, 'start');
const views = Object.fromEntries(ids.map((id) => [id, room.viewFor(id).game]));
const spies = ids.filter((id) => views[id].isSpy);
ok(spies.length === 1, 'one spy');
ok(views[spies[0]].word === null, 'the spy’s screen has no word');
ok(ids.filter((id) => id !== spies[0]).every((id) => views[id].word && views[id].spyName === undefined), 'others see the word, not the spy');
ok(room.viewFor(GM).game.spyName && room.viewFor(GM).game.word, 'GM sees everything');
ok(throws(() => send(ids[0], 'action', { type: 'voteOut', target: spies[0] })), 'a handed-over phone cannot run the game');
send(GM, 'action', { type: 'voteNow' });
send(GM, 'action', { type: 'voteOut', target: spies[0] });
ok(room.viewFor(GM).game.phase === 'over' && room.viewFor(GM).game.outcome.winner === 'group', 'GM votes out the spy → group wins');
send(GM, 'control', { op: 'lobby' });

// ----- Who Said That?: each player types on the handed-over phone -----
send(GM, 'selectGame', { gameId: 'whoSaidThat' });
send(GM, 'start');
for (const [i, id] of ids.entries()) send(id, 'action', { type: 'submit', text: `${names[i]} sings to plants` });
let g = room.viewFor(GM).game;
ok(g.phase === 'showing' && g.author, 'confessions in; GM sees the author');
ok(room.viewFor(ids[0]).game.author === null, 'a player’s screen hides the author');
send(GM, 'action', { type: 'reveal' });
ok(room.viewFor(ids[0]).game.author === room.viewFor(GM).game.author, 'reveal shows the author');
send(GM, 'control', { op: 'lobby' });

// ----- Last Letter: GM types the words, dictionary on -----
send(GM, 'selectGame', { gameId: 'lastLetter' });
send(GM, 'start');
send(GM, 'action', { type: 'word', word: 'elephant' });
g = room.viewFor(GM).game;
ok(g.letter === 't', 'chain moves on (letter t)');
const bad = send(GM, 'action', { type: 'word', word: 'tqzzx' }).reply;
ok(bad && /dictionary/.test(bad.rejected || ''), 'dictionary check works in the bundle');

// ----- timers: the page's setTimeout calls expireIfDue -----
const before = room.viewFor(GM).game.order.filter((o) => o.alive).length;
room.doc.timer.deadline = Date.now() - 1;
ok(room.expireIfDue() === true, 'an expired countdown is applied');
ok(room.viewFor(GM).game.order.filter((o) => o.alive).length === before - 1, 'slow player is out');
send(GM, 'control', { op: 'lobby' });

// ----- the saved document restores (refresh) -----
const restored = new E.Room(JSON.parse(JSON.stringify(room.doc)), gameData, () => true);
ok(restored.viewFor(GM).players.length === 5 && restored.isHost(GM), 'room survives a refresh (localStorage JSON)');

// ----- servers never accept GM-only actions -----
ok(!ROOM_EVENTS.has('addPlayer'), 'servers do not route addPlayer');
const net = new E.Room(E.newRoomDoc('ABCD'), gameData, () => true);
net.join(GM, 'Gina');
ok(throws(() => net.addPlayer(GM, 'Zed')), 'online rooms refuse addPlayer');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
