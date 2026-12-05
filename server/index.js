'use strict';

/**
 * Long-running host for `npm start` and Cloud Run. The IS_GCP flag (server/infra.js)
 * picks how it talks to browsers:
 *   IS_GCP=true  (default here)  Socket.IO, rooms in memory, server-side timers.
 *   IS_GCP=false                 the Vercel setup (api/socket.js): Socket.IO, rooms in Redis,
 *                                so it can be run and tested locally.
 * Both share server/core.
 */

require('./env'); // local .env, if any (must run before anything reads process.env)
const path = require('path');
const http = require('http');
const express = require('express');
const { IS_GCP } = require('./infra');
const { loadAll } = require('./data');
const localBundle = require('./local-bundle');
const { Room, newRoomDoc, randomCode, catalog } = require('./core/room');
const { handle, ROOM_EVENTS, validId } = require('./core/engine');

const PORT = Number(process.env.PORT) || 3000;
const ROOM_IDLE_MS = 30 * 60 * 1000; // close rooms nobody has been connected to for 30 minutes

// Also (re)writes public/local/ for GM-only mode, so it always matches these rules + files.
let data;
try {
  data = localBundle.build({ quiet: true });
} catch (err) {
  console.warn(`[local] could not write the GM-only mode files (${err.message}); using the built copy`);
  data = loadAll();
}
const GAME_CATALOG = catalog();
const app = express();
const server = http.createServer(app);
let io = null;

/** code -> { room: Room, sockets: Map<playerId, socketId>, handle: Timeout } */
const rooms = new Map();

function makeEntry(doc) {
  const entry = { sockets: new Map(), handle: null };
  entry.room = new Room(doc, data, (id) => entry.sockets.has(id));
  return entry;
}

const getEntry = (code) => rooms.get(String(code || '').toUpperCase().trim()) || null;

function broadcast(entry) {
  entry.room.doc.rev++;
  for (const [pid, sid] of entry.sockets) io.to(sid).emit('state', entry.room.viewFor(pid));
}

/** Fire the room's countdown when it reaches zero (server-side timer for this host). */
function schedule(entry) {
  clearTimeout(entry.handle);
  const deadline = entry.room.deadline();
  if (!deadline) return;
  entry.handle = setTimeout(() => {
    if (entry.room.expireIfDue()) broadcast(entry);
    schedule(entry);
  }, Math.max(0, deadline - Date.now()) + 5);
}

app.disable('x-powered-by');
app.get('/healthz', (_req, res) => res.json({ ok: true, setup: IS_GCP ? 'gcp' : 'vercel', rooms: rooms.size }));
if (IS_GCP) {
  app.get('/api/config', (_req, res) => res.json({ transport: 'socket', socketPath: '/socket.io', serverless: false, catalog: GAME_CATALOG }));
  startSockets();
} else {
  // Vercel setup: the same Socket.IO-over-Redis server that api/socket.js runs on Vercel.
  require('./vercel/socket').attach(server);
  app.get('/api/config', require('../api/config'));
}
app.get('/sw.js', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-cache'); // phones must always see a new service worker
  next();
});
app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));

function startSockets() {
  const { Server } = require('socket.io');
  io = new Server(server, {
    pingInterval: 20000,
    pingTimeout: 20000,
    // Lets a phone that briefly lost signal resume the same socket session.
    connectionStateRecovery: { maxDisconnectionDuration: 2 * 60 * 1000 },
  });
  io.on('connection', (socket) => {
    /** Run a handler, ack { ok, ...result } or { ok:false, error }, then broadcast + reschedule the room. */
    const on = (event, handler) => {
      socket.on(event, (payload, ack) => {
        const reply = typeof ack === 'function' ? ack : () => {};
        let entry = null;
        try {
          const result = handler(payload || {}, (e) => (entry = e)) || {};
          reply({ ok: true, ...result });
        } catch (err) {
          reply({ ok: false, error: err.message || 'Something went wrong' });
          // Rule violations are thrown as plain Error; anything else (TypeError…) is a bug worth logging.
          if (!err || err.constructor !== Error) console.error(`[${event}]`, err);
        }
        if (entry) {
          broadcast(entry);
          schedule(entry);
        }
      });
    };

    const bind = (entry, playerId) => {
      const prev = socket.data.code && getEntry(socket.data.code);
      if (prev && prev !== entry) prev.sockets.delete(socket.data.playerId);
      const old = entry.sockets.get(playerId);
      if (old && old !== socket.id) io.to(old).emit('replaced');
      entry.sockets.set(playerId, socket.id);
      socket.data.code = entry.room.code;
      socket.data.playerId = playerId;
    };

    on('create', ({ name, playerId }, setEntry) => {
      if (!validId(playerId)) throw new Error('Bad player id');
      let code;
      do code = randomCode();
      while (rooms.has(code));
      const entry = makeEntry(newRoomDoc(code));
      entry.room.join(playerId, name); // throws on a bad name before the room exists
      rooms.set(code, entry);
      bind(entry, playerId);
      setEntry(entry);
      return { code };
    });

    on('join', ({ code, name, playerId }, setEntry) => {
      if (!validId(playerId)) throw new Error('Bad player id');
      const entry = getEntry(code);
      if (!entry) throw new Error(`No room with code "${String(code || '').toUpperCase()}"`);
      const id = entry.room.join(playerId, name);
      bind(entry, id);
      setEntry(entry);
      return { code: entry.room.code, playerId: id };
    });

    // Reconnect after a refresh or network drop: same browser, same seat.
    on('resume', ({ code, playerId }, setEntry) => {
      const entry = getEntry(code);
      if (!entry || !validId(playerId) || !entry.room.has(playerId)) throw new Error('That room has closed');
      bind(entry, playerId);
      setEntry(entry);
      return { code: entry.room.code };
    });

    for (const event of ROOM_EVENTS) {
      on(event, (payload, setEntry) => {
        const { code, playerId } = socket.data;
        const entry = code && getEntry(code);
        if (!entry || !entry.room.has(playerId)) throw new Error('You are not in a room');
        setEntry(entry);
        const { reply, kicked } = handle(entry.room, playerId, event, payload);
        if (event === 'leave') {
          entry.sockets.delete(playerId);
          socket.data.code = null;
          socket.data.playerId = null;
        }
        if (kicked) {
          const sid = entry.sockets.get(kicked);
          if (sid) io.to(sid).emit('kicked');
          entry.sockets.delete(kicked);
        }
        return reply || {};
      });
    }

    socket.on('disconnect', () => {
      const entry = socket.data.code && getEntry(socket.data.code);
      if (!entry) return;
      if (entry.sockets.get(socket.data.playerId) === socket.id) {
        entry.sockets.delete(socket.data.playerId);
        entry.room.doc.lastActive = Date.now();
        broadcast(entry);
      }
    });
  });
}

setInterval(() => {
  const now = Date.now();
  for (const [code, entry] of rooms) {
    if (entry.sockets.size === 0 && now - entry.room.doc.lastActive > ROOM_IDLE_MS) {
      clearTimeout(entry.handle);
      rooms.delete(code);
      console.log(`[rooms] closed idle room ${code}`);
    }
  }
}, 5 * 60 * 1000).unref();

server.listen(PORT, () =>
  console.log(`Word Game House listening on http://localhost:${PORT} (${IS_GCP ? 'GCP setup: rooms in memory' : require('./vercel/service').roomsAvailable() ? 'Vercel setup: rooms in Redis' : 'Vercel setup without Redis: GM only'})`)
);

function shutdown() {
  console.log('Shutting down…');
  if (io) io.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
