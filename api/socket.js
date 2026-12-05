'use strict';

// WebSocket endpoint on Vercel: Socket.IO at /api/socket/socket.io (see server/vercel/socket.js).
const http = require('http');
const { attach } = require('../server/vercel/socket');

const server = http.createServer();
attach(server);

module.exports = server;
