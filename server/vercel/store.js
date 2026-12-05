'use strict';

/**
 * Room storage for the Vercel deployment. Rooms are JSON documents in Redis;
 * nothing else is stored (no accounts, no history).
 *
 *   room:<CODE>   the room document (expires 12 h after the last change)
 *   lock:<CODE>   short lock so two requests never change a room at once
 *   seen:<CODE>   hash playerId -> last heartbeat (ms), used for "online"
 *
 * Set STORE=memory to use an in-process map instead (tests / local dev).
 */

const { getRedis } = require('./redis');

const ROOM_TTL_S = 12 * 60 * 60;
const LOCK_TTL_MS = 5000;
const LOCK_WAIT_MS = 4000;

const RELEASE_LUA = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

function redisStore() {
  const redis = getRedis();
  return {
    async getRoom(code) {
      const raw = await redis.get(`room:${code}`);
      return raw ? JSON.parse(raw) : null;
    },
    async saveRoom(doc) {
      await redis.set(`room:${doc.code}`, JSON.stringify(doc), 'EX', ROOM_TTL_S);
    },
    /** Create only if the code is free. Returns false when taken. */
    async createRoom(doc) {
      return (await redis.set(`room:${doc.code}`, JSON.stringify(doc), 'EX', ROOM_TTL_S, 'NX')) === 'OK';
    },
    async tryLock(code, token) {
      return (await redis.set(`lock:${code}`, token, 'PX', LOCK_TTL_MS, 'NX')) === 'OK';
    },
    async unlock(code, token) {
      await redis.eval(RELEASE_LUA, 1, `lock:${code}`, token);
    },
    async seen(code) {
      const h = (await redis.hgetall(`seen:${code}`)) || {};
      const out = {};
      for (const [k, v] of Object.entries(h)) out[k] = Number(v);
      return out;
    },
    async markSeen(code, playerId, ts) {
      await redis.hset(`seen:${code}`, playerId, String(ts));
      await redis.expire(`seen:${code}`, ROOM_TTL_S);
    },
    async unmarkSeen(code, playerId) {
      await redis.hdel(`seen:${code}`, playerId);
    },
  };
}

function memoryStore() {
  const rooms = new Map();
  const locks = new Map();
  const seen = new Map();
  const clone = (x) => JSON.parse(JSON.stringify(x));
  return {
    async getRoom(code) {
      return rooms.has(code) ? clone(rooms.get(code)) : null;
    },
    async saveRoom(doc) {
      rooms.set(doc.code, clone(doc));
    },
    async createRoom(doc) {
      if (rooms.has(doc.code)) return false;
      rooms.set(doc.code, clone(doc));
      return true;
    },
    async tryLock(code, token) {
      const l = locks.get(code);
      if (l && l.until > Date.now()) return false;
      locks.set(code, { token, until: Date.now() + LOCK_TTL_MS });
      return true;
    },
    async unlock(code, token) {
      if (locks.get(code) && locks.get(code).token === token) locks.delete(code);
    },
    async seen(code) {
      return { ...(seen.get(code) || {}) };
    },
    async markSeen(code, playerId, ts) {
      if (!seen.has(code)) seen.set(code, {});
      seen.get(code)[playerId] = ts;
    },
    async unmarkSeen(code, playerId) {
      if (seen.has(code)) delete seen.get(code)[playerId];
    },
  };
}

let store = null;
function getStore() {
  if (!store) store = process.env.STORE === 'memory' ? memoryStore() : redisStore();
  return store;
}

/** Run `fn` while holding the room's lock (waits for another request to finish). */
async function withLock(code, fn) {
  const s = getStore();
  const token = Math.random().toString(36).slice(2);
  const until = Date.now() + LOCK_WAIT_MS;
  let wait = 25;
  while (!(await s.tryLock(code, token))) {
    if (Date.now() > until) throw new Error('The room is busy. Try again.');
    await new Promise((r) => setTimeout(r, wait));
    wait = Math.min(wait * 2, 200);
  }
  try {
    return await fn();
  } finally {
    await s.unlock(code, token);
  }
}

module.exports = { getStore, withLock, _setStore: (s) => (store = s), memoryStore };
