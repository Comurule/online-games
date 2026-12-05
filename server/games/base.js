'use strict';

/**
 * Shared building blocks for every game: a server-side countdown timer,
 * a no-repeat card deck, settings validation and small helpers.
 */

/**
 * Countdown timer whose whole state is a plain JSON object (`t`), so it can be
 * stored in Redis between serverless requests. Nothing here schedules anything:
 * whoever hosts the room checks `due()` (a setTimeout locally, a client "tick"
 * request on Vercel) and then calls the game's onExpire(label).
 */
class Timer {
  constructor(t) {
    this.t = t;
    if (!('active' in t)) this.reset();
  }

  reset() {
    Object.assign(this.t, {
      active: false,
      off: false, // started with "Off" (no limit)
      paused: false,
      deadline: null, // epoch ms while running
      remaining: null, // ms while paused
      durationMs: null,
      label: null,
    });
  }

  /** Start a countdown. `seconds` of null/0 means "Off": nothing expires, the GM advances by hand. */
  start(seconds, label) {
    this.reset();
    this.t.active = true;
    this.t.label = label || null;
    if (!seconds) {
      this.t.off = true;
      return;
    }
    this.t.durationMs = seconds * 1000;
    this.t.deadline = Date.now() + this.t.durationMs;
  }

  /** True when a running countdown has reached zero. */
  due(now = Date.now()) {
    return Boolean(this.t.active && !this.t.paused && this.t.deadline && now >= this.t.deadline);
  }

  pause() {
    if (!this.t.deadline || this.t.paused) return false;
    this.t.remaining = Math.max(0, this.t.deadline - Date.now());
    this.t.deadline = null;
    this.t.paused = true;
    return true;
  }

  resume() {
    if (!this.t.paused) return false;
    this.t.paused = false;
    this.t.deadline = Date.now() + this.t.remaining;
    this.t.remaining = null;
    return true;
  }

  extend(seconds) {
    const ms = seconds * 1000;
    if (this.t.paused) {
      this.t.remaining += ms;
      this.t.durationMs += ms;
      return true;
    }
    if (this.t.deadline) {
      this.t.durationMs += ms;
      this.t.deadline += ms;
      return true;
    }
    return false;
  }

  /** Remaining ms (running or paused), or null when not counting down. */
  remainingMs() {
    if (this.t.paused) return this.t.remaining;
    if (this.t.deadline) return Math.max(0, this.t.deadline - Date.now());
    return null;
  }

  snapshot() {
    const t = this.t;
    return {
      active: t.active,
      off: t.off,
      paused: t.paused,
      deadline: t.deadline,
      remainingMs: this.remainingMs(),
      durationMs: t.durationMs,
      label: t.label,
    };
  }
}

/**
 * Deals items without repeats until the deck is used up, then reshuffles.
 * Only the pile of remaining indices is stored (in `st`), so it fits in JSON.
 */
class Deck {
  constructor(items, st) {
    this.items = items;
    this.st = st;
    if (!Array.isArray(st.pile)) st.pile = [];
  }

  draw() {
    if (this.items.length === 0) return null;
    // Drop indices that no longer exist (content files changed between deploys).
    if (this.st.pile.some((i) => i >= this.items.length)) this.st.pile = [];
    if (this.st.pile.length === 0) this.st.pile = shuffle(this.items.map((_, i) => i));
    return this.items[this.st.pile.pop()];
  }
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * Settings schema entries:
 *   { type: 'timer',  label, default, min, max, step }  value: seconds or null (Off)
 *   { type: 'number', label, default, min, max, step }
 *   { type: 'bool',   label, default }
 */
function defaultSettings(schema) {
  const out = {};
  for (const [key, def] of Object.entries(schema)) out[key] = def.default;
  return out;
}

/** Returns the validated value, or throws an Error with a readable message. */
function validateSetting(schema, key, value) {
  const def = schema[key];
  if (!def) throw new Error(`Unknown setting "${key}"`);
  if (def.type === 'bool') return Boolean(value);
  if (def.type === 'timer' && (value === null || value === 'off')) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`${def.label} must be a number`);
  const rounded = Math.round(n);
  if (rounded < def.min || rounded > def.max) {
    throw new Error(`${def.label} must be between ${def.min} and ${def.max}`);
  }
  return rounded;
}

function normalizeWord(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Tally votes ({voterId: targetId}). Returns { counts, top: [ids with max votes], max }. */
function tally(votes) {
  const counts = {};
  for (const target of Object.values(votes)) {
    if (target == null) continue;
    counts[target] = (counts[target] || 0) + 1;
  }
  let max = 0;
  for (const c of Object.values(counts)) max = Math.max(max, c);
  const top = Object.keys(counts).filter((id) => counts[id] === max && max > 0);
  return { counts, top, max };
}

module.exports = {
  Timer,
  Deck,
  shuffle,
  pick,
  defaultSettings,
  validateSetting,
  normalizeWord,
  tally,
};
