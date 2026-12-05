'use strict';

/**
 * Which infrastructure this deployment runs on.
 *
 *   IS_GCP=true   Long-running server (Cloud Run and local `npm start`): Socket.IO,
 *                 rooms in memory, server-side timers. Needs nothing else.
 *   IS_GCP=false  Vercel setup: Socket.IO on Vercel's WebSockets (api/socket.js),
 *                 rooms + cross-instance delivery via Redis. Needs REDIS_URL.
 *
 * `npm start` and cloudbuild.yaml set it to true. Unset: false on Vercel (which sets VERCEL=1), true elsewhere.
 */
function flag(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}

const IS_GCP = flag(process.env.IS_GCP, !process.env.VERCEL);

module.exports = { IS_GCP };
