'use strict';

/**
 * Real-time delivery for the Vercel deployment, over Vercel's own WebSockets
 * (Socket.IO in api/socket.js).
 *
 * Every player's socket joins a private Socket.IO room, `wgh:<CODE>:<playerId>`,
 * and receives only their own view there, so secrets (the spy's word, the Heads Up
 * card…) never reach the wrong phone.
 *
 * Players in one game may be connected to different function instances, which
 * share no memory. So views are published through Redis (Socket.IO's Redis
 * emitter), and every instance's Redis adapter hands them to its own sockets.
 *
 * Without REDIS_URL (local `npm run start:vercel` with STORE=memory) there is only
 * one process, so views go straight to the local Socket.IO server.
 * Set PUBLISH=memory to record messages in-process instead (tests).
 */

const { getRedis, redisUrl } = require('./redis');

const channelName = (code, playerId) => `wgh:${code}:${playerId}`;

function redisPublisher() {
  const { Emitter } = require('@socket.io/redis-emitter');
  const emitter = new Emitter(getRedis());
  return {
    async publish(code, playerId, name, data) {
      emitter.to(channelName(code, playerId)).emit(name, data);
    },
  };
}

function ioPublisher(io) {
  return {
    async publish(code, playerId, name, data) {
      io.to(channelName(code, playerId)).emit(name, data);
    },
  };
}

function memoryPublisher() {
  const sent = [];
  return {
    sent,
    async publish(code, playerId, name, data) {
      sent.push({ channel: channelName(code, playerId), playerId, name, data: JSON.parse(JSON.stringify(data)) });
    },
  };
}

let publisher = null;
function getPublisher() {
  if (!publisher) {
    if (process.env.PUBLISH === 'memory') publisher = memoryPublisher();
    else if (redisUrl()) publisher = redisPublisher();
    else throw new Error('No publisher: set REDIS_URL');
  }
  return publisher;
}

module.exports = { getPublisher, channelName, ioPublisher, memoryPublisher, _setPublisher: (p) => (publisher = p) };
