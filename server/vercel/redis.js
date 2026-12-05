'use strict';

/**
 * One shared Redis connection per function instance (reused across requests).
 * Uses the TCP URL that Vercel's Redis integrations inject: REDIS_URL, or KV_URL
 * (older Upstash/KV naming). Upstash URLs start with rediss:// (TLS).
 */

let client = null;

function redisUrl() {
  return process.env.REDIS_URL || process.env.KV_URL || '';
}

function getRedis() {
  if (client) return client;
  const url = redisUrl();
  if (!url) throw new Error('Redis is not configured: set REDIS_URL (connect a Redis store to the Vercel project)');
  const Redis = require('ioredis');
  client = new Redis(url, { maxRetriesPerRequest: 3, enableAutoPipelining: true });
  client.on('error', (err) => console.error('[redis]', err.message));
  return client;
}

module.exports = { getRedis, redisUrl };
