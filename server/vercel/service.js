'use strict';

/**
 * The Vercel request handler logic (transport-free, so it can be tested).
 * Each request arrives over the Socket.IO connection (server/vercel/socket.js):
 * lock the room → load its JSON from Redis → apply the event with the shared
 * engine → save → publish each online player's own view to their private room.
 *
 * There are no server timers here. A countdown is a stored deadline; when it
 * reaches zero, players' browsers send "tick" and the engine applies it (the
 * deadline is checked server-side, so early or duplicate ticks do nothing).
 */

const { loadAll } = require('../data');
const { Room, newRoomDoc, randomCode, catalog } = require('../core/room');
const { handle, ROOM_EVENTS, validId } = require('../core/engine');
const { getStore, withLock } = require('./store');
const { getPublisher } = require('./publish');
const { redisUrl } = require('./redis');

const ONLINE_MS = 45 * 1000; // a player is "online" if we heard from them in the last 45 s

let data = null;
const content = () => data || (data = loadAll());

const normCode = (code) => String(code || '').toUpperCase().trim();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Build a Room whose "online" check uses the heartbeat hash. */
function hydrate(doc, seen, now) {
  return new Room(doc, content(), (id) => seen[id] !== undefined && now - seen[id] < ONLINE_MS);
}

/** Publish every online player's own view (and always the caller's). */
async function publishAll(room, seen, now, alsoTo) {
  const pub = getPublisher();
  const targets = room.doc.order.filter((id) => id === alsoTo || (seen[id] !== undefined && now - seen[id] < ONLINE_MS));
  await Promise.all(
    targets.map((id) =>
      pub.publish(room.code, id, 'state', room.viewFor(id)).catch((err) => console.error('[publish]', err.message))
    )
  );
}

/**
 * One API call. `body` = { event, payload, code, playerId }.
 * Returns the reply object ({ ok: true, ... } or throws an Error with a message).
 */
async function rpc(body) {
  const { event } = body || {};
  const payload = (body && body.payload) || {};
  const playerId = body && body.playerId;
  if (!validId(playerId)) throw new HttpError(400, 'Bad player id');
  const store = getStore();
  const now = Date.now();

  if (event === 'create') {
    for (let attempt = 0; attempt < 10; attempt++) {
      const doc = newRoomDoc(randomCode());
      const room = hydrate(doc, { [playerId]: now }, now);
      room.join(playerId, payload.name); // throws on a bad name before the room exists
      doc.rev = 1;
      if (await store.createRoom(doc)) {
        await store.markSeen(doc.code, playerId, now);
        return { ok: true, code: doc.code, playerId, state: room.viewFor(playerId) };
      }
    }
    throw new Error('Could not create a room. Try again.');
  }

  const code = normCode(body.code || payload.code);
  if (!/^[A-Z]{4}$/.test(code)) throw new Error('Enter the 4-letter room code');

  // Heartbeat: no lock and no write to the room, just "I'm here" + a fresh view.
  if (event === 'heartbeat') {
    const doc = await store.getRoom(code);
    if (!doc || !doc.players[playerId]) throw new HttpError(404, 'That room has closed');
    const seen = await store.seen(code);
    const wasOnline = seen[playerId] !== undefined && now - seen[playerId] < ONLINE_MS;
    await store.markSeen(code, playerId, now);
    seen[playerId] = now;
    const room = hydrate(doc, seen, now);
    // Coming back online changes everyone's player list.
    if (!wasOnline) await publishAll(room, seen, now, playerId);
    return { ok: true, state: room.viewFor(playerId) };
  }

  // Tab closed: show the player as offline right away.
  if (event === 'bye') {
    const doc = await store.getRoom(code);
    if (!doc || !doc.players[playerId]) return { ok: true };
    await store.unmarkSeen(code, playerId);
    const seen = await store.seen(code);
    await publishAll(hydrate(doc, seen, now), seen, now, null);
    return { ok: true };
  }

  if (event !== 'join' && event !== 'resume' && !ROOM_EVENTS.has(event)) throw new HttpError(400, 'Unknown request');

  return withLock(code, async () => {
    const doc = await store.getRoom(code);
    if (!doc) throw new HttpError(404, event === 'join' ? `No room with code "${code}"` : 'That room has closed');
    const seen = await store.seen(code);
    const room = hydrate(doc, seen, now);
    let result = {};
    let me = playerId;
    let kicked = null;

    if (event === 'join') {
      me = room.join(playerId, payload.name);
      result.playerId = me;
    } else if (event === 'resume') {
      if (!room.has(playerId)) throw new HttpError(404, 'That room has closed');
    } else {
      if (!room.has(playerId)) throw new HttpError(403, 'You are not in a room');
      const out = handle(room, playerId, event, payload);
      result = { ...(out.reply || {}) };
      kicked = out.kicked;
    }

    if (event === 'leave') {
      await store.unmarkSeen(code, playerId);
      delete seen[playerId];
    } else {
      await store.markSeen(code, me, now);
      seen[me] = now;
    }
    if (kicked) {
      await store.unmarkSeen(code, kicked);
      delete seen[kicked];
    }

    doc.rev = (doc.rev || 0) + 1;
    await store.saveRoom(doc);
    await publishAll(room, seen, now, event === 'leave' ? null : me);
    if (kicked) await getPublisher().publish(code, kicked, 'kicked', {}).catch(() => {});

    const reply = { ok: true, code, ...result };
    if (event !== 'leave') reply.state = room.viewFor(me);
    return reply;
  });
}

/** Path the Socket.IO server listens on (api/socket.js → /api/socket, plus Socket.IO's own /socket.io). */
const SOCKET_PATH = '/api/socket/socket.io';

/** Rooms need Redis (or the in-memory store, for tests and local runs). */
const roomsAvailable = () => Boolean(redisUrl()) || process.env.STORE === 'memory';

/**
 * What the browser needs to connect: Socket.IO on Vercel's WebSockets, with client
 * ticks and heartbeats. Without Redis there are no rooms: transport 'none' tells the
 * page to offer only GM-only mode (which runs in the browser and needs no server).
 */
function config() {
  if (!roomsAvailable()) {
    return { transport: 'none', reason: 'Online rooms aren’t set up on this server yet.', catalog: catalog() };
  }
  return { transport: 'socket', socketPath: SOCKET_PATH, serverless: true, catalog: catalog() };
}

module.exports = { rpc, config, roomsAvailable, HttpError, ONLINE_MS, SOCKET_PATH };
