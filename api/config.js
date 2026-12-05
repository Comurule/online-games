'use strict';

// GET /api/config  →  { transport: 'socket', socketPath, serverless: true, catalog }
const { config } = require('../server/vercel/service');

module.exports = (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=60');
  res.status(200).json(config());
};
