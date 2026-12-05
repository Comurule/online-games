'use strict';

/**
 * Every in-room request, independent of transport. Both hosts call this:
 * the Socket.IO server (server/index.js) and the Vercel functions (api/rpc.js).
 *
 * Returns { reply, kicked } where `reply` is merged into the caller's answer
 * and `kicked` is a player id that should be told they were removed.
 */
function handle(room, playerId, event, payload) {
  const p = payload || {};
  // Apply a countdown that ran out since the last request before anything else.
  room.expireIfDue();
  let reply = null;
  let kicked = null;
  switch (event) {
    case 'tick':
      // Only here to let the expiry above happen (Vercel clients send it when a countdown hits zero).
      break;
    case 'leave':
      room.removePlayer(playerId);
      break;
    case 'kick': {
      room.requireHost(playerId);
      if (p.playerId === playerId) throw new Error("You can't remove yourself");
      if (!room.has(p.playerId)) throw new Error('No such player');
      room.removePlayer(p.playerId);
      kicked = p.playerId;
      break;
    }
    case 'makeHost':
      room.makeHost(playerId, p.playerId);
      break;
    case 'award':
      room.award(playerId, p.playerId, p.points);
      break;
    case 'applySuggestion':
      room.applySuggestion(playerId, p.id);
      break;
    case 'addPlayer':
      // GM-only rooms (in the browser) only; never listed in ROOM_EVENTS, so servers refuse it.
      reply = { playerId: room.addPlayer(playerId, p.name) };
      break;
    case 'setMode':
      room.setMode(playerId, p.mode);
      break;
    case 'selectGame':
      room.selectGame(playerId, p.gameId);
      break;
    case 'setSetting':
      room.setSetting(playerId, p.gameId, p.key, p.value);
      break;
    case 'resetSettings':
      room.resetSettings(playerId, p.gameId);
      break;
    case 'start':
      room.startGame(playerId);
      break;
    case 'control':
      room.control(playerId, p.op);
      break;
    case 'action':
      reply = room.gameAction(playerId, p);
      break;
    default:
      throw new Error('Unknown request');
  }
  room.doc.lastActive = Date.now();
  return { reply, kicked };
}

/** Events that need a room the caller already belongs to. */
const ROOM_EVENTS = new Set([
  'tick',
  'leave',
  'kick',
  'makeHost',
  'award',
  'applySuggestion',
  'setMode',
  'selectGame',
  'setSetting',
  'resetSettings',
  'start',
  'control',
  'action',
]);

const validId = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(v);

module.exports = { handle, ROOM_EVENTS, validId };
