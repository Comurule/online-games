'use strict';

/**
 * Socket.IO server for the Vercel setup (IS_GCP=false). Used by api/socket.js on
 * Vercel and mounted by server/index.js for `npm run start:vercel`.
 *
 * Unlike the GCP server, it keeps nothing in memory: every event is handed to
 * service.rpc(), which works on the room stored in Redis. A Vercel function holds
 * a WebSocket for at most its maxDuration, then the browser reconnects (possibly
 * to another instance) and resumes; the Redis adapter makes that invisible.
 */

const { Server } = require('socket.io');
const { rpc, roomsAvailable, SOCKET_PATH } = require('./service');
const { channelName, ioPublisher, _setPublisher } = require('./publish');
const { getRedis, redisUrl } = require('./redis');

const ENTRY_EVENTS = new Set(['create', 'join', 'resume']);

function attach(server) {
  const io = new Server(server, {
    path: SOCKET_PATH,
    transports: ['websocket'], // long-polling can't work across function instances
    pingInterval: 20000,
    pingTimeout: 20000,
  });

  if (!roomsAvailable()) {
    console.warn('[rooms] No REDIS_URL: online rooms are off. Only GM-only mode is available.');
  } else if (redisUrl() && process.env.PUBLISH !== 'memory') {
    // Deliver what any instance publishes to the sockets connected to this one.
    const { createAdapter } = require('@socket.io/redis-adapter');
    const pub = getRedis();
    const sub = pub.duplicate();
    sub.on('error', (err) => console.error('[redis sub]', err.message));
    io.adapter(createAdapter(pub, sub));
  } else if (process.env.PUBLISH !== 'memory') {
    _setPublisher(ioPublisher(io)); // single process (STORE=memory): publish straight to local sockets
  }

  io.use((_socket, next) => (roomsAvailable() ? next() : next(new Error('Online rooms aren’t set up on this server'))));

  io.on('connection', (socket) => {
    socket.onAny(async (event, payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      const p = payload && typeof payload === 'object' ? payload : {};
      const isEntry = ENTRY_EVENTS.has(event);
      // After create/join/resume the socket is bound to one seat; before, it says who it is.
      const playerId = isEntry ? p.playerId : socket.data.playerId;
      const code = isEntry ? p.code : socket.data.code;
      if (!isEntry && !playerId) return reply({ ok: false, error: 'You are not in a room' });
      try {
        const res = await rpc({ event, payload: p, code, playerId });
        if (isEntry && res.ok) {
          const me = res.playerId || playerId;
          if (socket.data.channel) socket.leave(socket.data.channel);
          socket.data = { code: res.code, playerId: me, channel: channelName(res.code, me) };
          socket.join(socket.data.channel);
        }
        if (event === 'leave' && res.ok) {
          socket.leave(socket.data.channel);
          socket.data = {};
        }
        reply(res);
      } catch (err) {
        if (!err || (err.constructor !== Error && !err.status)) console.error(`[${event}]`, err);
        reply({ ok: false, status: err.status, error: err.status || err.constructor === Error ? err.message : 'Something went wrong' });
      }
    });

    // Closing the tab shows the player offline straight away (a lost signal is caught by the heartbeat timeout).
    socket.on('disconnect', (reason) => {
      const { code, playerId } = socket.data || {};
      if (!code || !playerId) return;
      if (reason === 'client namespace disconnect' || reason === 'transport close') {
        rpc({ event: 'bye', code, playerId }).catch(() => {});
      }
    });
  });

  return io;
}

module.exports = { attach };
