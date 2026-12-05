'use strict';

/**
 * A room, wrapped around a plain JSON document (`doc`) so it can live in memory
 * (local / Cloud Run server) or be saved to Redis between serverless requests
 * (Vercel). The document holds everything: players, scores, settings, decks,
 * the running game's state and the timer.
 *
 * Who is online is NOT stored in the document: the host passes `isConnected`
 * (socket connections locally, recent heartbeats on Vercel).
 */

const { Timer, Deck, defaultSettings, validateSetting } = require('../games/base');
const GAMES = require('../games');

const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I / O to avoid confusion with 1 / 0
const MAX_PLAYERS = 20;
const MAX_NAME = 20;
const EXTEND_SECONDS = 10;

function randomCode() {
  return Array.from({ length: 4 }, () => CODE_LETTERS[Math.floor(Math.random() * CODE_LETTERS.length)]).join('');
}

/**
 * @param {string} code
 * @param {{ local?: boolean }} [opts]  local: a GM-only room that runs entirely in the
 *   GM's browser (no server, players added by name, always played in person).
 */
function newRoomDoc(code, opts) {
  const local = !!(opts && opts.local);
  const settings = {};
  for (const [id, mod] of Object.entries(GAMES)) settings[id] = defaultSettings(mod.settingsSchema);
  return {
    code,
    rev: 0, // bumped on every save; clients ignore older views
    players: {}, // id -> { id, name, score }
    order: [], // join order
    hostId: null,
    selectedGame: Object.keys(GAMES)[0],
    mode: local ? 'offline' : 'online', // 'online' (everyone plays on their phone) | 'offline' (in person, phones only watch)
    local, // GM-only: the whole room lives on the GM's device
    settings,
    decks: {}, // deck key -> { pile: [indices] }
    game: null, // { id, playerIds, offline, state }
    timer: {},
    awards: [], // recent GM awards: { id, playerId, name, points, reason }
    awardSeq: 0,
    applied: [], // suggestion ids already applied in the current game
    lastActive: Date.now(),
  };
}

class Room {
  /**
   * @param {object} doc  the room's JSON document (mutated in place)
   * @param {object} data game content from server/data
   * @param {(id: string) => boolean} isConnected
   */
  constructor(doc, data, isConnected) {
    this.doc = doc;
    this.data = data;
    this.isConnected = isConnected || (() => true);
    this.timer = new Timer(doc.timer);
    this._instance = null;
  }

  get code() {
    return this.doc.code;
  }

  // ---------- players ----------

  player(id) {
    return this.doc.players[id] || null;
  }

  has(id) {
    return Boolean(this.doc.players[id]);
  }

  /**
   * Join (or rejoin) the room. Returns the player id to use: a new player with
   * the same name as an offline one takes that seat back (new phone, cleared browser…).
   */
  join(id, rawName) {
    if (this.has(id)) return id;
    const name = cleanName(rawName);
    if (!name) throw new Error('Enter a name');
    const same = Object.values(this.doc.players).find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (same && !this.isConnected(same.id)) return same.id;
    if (same) throw new Error(`"${name}" is already in this room. Pick another name.`);
    if (this.doc.order.length >= MAX_PLAYERS) throw new Error('This room is full');
    this.doc.players[id] = { id, name, score: 0 };
    this.doc.order.push(id);
    if (!this.doc.hostId) this.doc.hostId = id;
    return id;
  }

  removePlayer(id) {
    if (!this.has(id)) return;
    delete this.doc.players[id];
    this.doc.order = this.doc.order.filter((x) => x !== id);
    if (this.doc.hostId === id) {
      this.doc.hostId = this.doc.order.find((x) => this.isConnected(x)) || this.doc.order[0] || null;
      // The new GM may have been playing and must not see secrets mid-game.
      if (this.doc.game) this.stopGame();
    }
    const inst = this.instance();
    if (inst && inst.onPlayerLeft) this.safe(() => inst.onPlayerLeft(id));
  }

  isHost(id) {
    return id === this.doc.hostId;
  }

  requireHost(id) {
    if (!this.isHost(id)) throw new Error('Only the game master can do that');
  }

  /** Connected players who can play: everyone except the GM. */
  playingIds() {
    return this.doc.order.filter((id) => id !== this.doc.hostId && this.isConnected(id));
  }

  connectedCount() {
    return this.doc.order.filter((id) => this.isConnected(id)).length;
  }

  makeHost(byId, target) {
    this.requireHost(byId);
    if (this.doc.game) throw new Error('Change the game master between games');
    if (!this.has(target)) throw new Error('No such player');
    this.doc.hostId = target;
  }

  // ---------- scoring ----------

  /** GM gives (or takes) points. */
  award(byId, targetId, points, reason) {
    this.requireHost(byId);
    if (targetId === this.doc.hostId) throw new Error('The game master does not score');
    const p = this.player(targetId);
    if (!p) throw new Error('No such player');
    const n = Math.round(Number(points));
    if (!Number.isFinite(n) || n === 0 || Math.abs(n) > 20) throw new Error('Points must be between -20 and 20');
    p.score += n;
    this.doc.awards.push({ id: ++this.doc.awardSeq, playerId: targetId, name: p.name, points: n, reason: reason || null });
    if (this.doc.awards.length > 30) this.doc.awards.shift();
  }

  /** Apply one of the game's one-tap scoring suggestions (once). */
  applySuggestion(byId, suggestionId) {
    this.requireHost(byId);
    const inst = this.instance();
    if (!inst) throw new Error('No game is running');
    const list = (inst.suggestions && inst.suggestions()) || [];
    const sug = list.find((x) => x.id === suggestionId);
    if (!sug) throw new Error('That suggestion is no longer available');
    if (this.doc.applied.includes(sug.id)) throw new Error('Already given');
    this.doc.applied.push(sug.id);
    for (const [pid, n] of Object.entries(sug.awards)) {
      if (this.has(pid) && pid !== this.doc.hostId && n) this.award(byId, pid, n, sug.label);
    }
  }

  // ---------- game master controls ----------

  setMode(byId, mode) {
    this.requireHost(byId);
    if (mode !== 'online' && mode !== 'offline') throw new Error('Unknown mode');
    if (this.doc.local) throw new Error('A GM-only room is always played in person');
    if (this.doc.game) throw new Error('Change the mode between games');
    this.doc.mode = mode;
  }

  /** GM-only rooms: the GM adds players by name (there is nobody to join). */
  addPlayer(byId, name) {
    this.requireHost(byId);
    if (!this.doc.local) throw new Error('Players join with the room code');
    const id = `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    return this.join(id, name);
  }

  selectGame(byId, gameId) {
    this.requireHost(byId);
    if (!GAMES[gameId]) throw new Error('Unknown game');
    if (this.doc.game) throw new Error('Finish the current game first');
    this.doc.selectedGame = gameId;
  }

  setSetting(byId, gameId, key, value) {
    this.requireHost(byId);
    const mod = GAMES[gameId];
    if (!mod) throw new Error('Unknown game');
    // Live: games read settings at the start of each turn/round, so a change
    // made mid-game applies from the next one.
    this.doc.settings[gameId][key] = validateSetting(mod.settingsSchema, key, value);
  }

  resetSettings(byId, gameId) {
    this.requireHost(byId);
    const mod = GAMES[gameId];
    if (!mod) throw new Error('Unknown game');
    this.doc.settings[gameId] = defaultSettings(mod.settingsSchema);
  }

  startGame(byId) {
    this.requireHost(byId);
    const gameId = this.doc.selectedGame;
    const mod = GAMES[gameId];
    const playerIds = this.playingIds();
    if (playerIds.length < mod.minPlayers) {
      throw new Error(`${mod.name} needs at least ${mod.minPlayers} players online, not counting the game master`);
    }
    const problem = mod.checkData ? mod.checkData(this.data) : null;
    if (problem) throw new Error(problem);
    this.stopGame();
    this.doc.applied = [];
    const offline = this.doc.mode === 'offline';
    this.doc.game = { id: gameId, playerIds, offline, state: null };
    const inst = this.instance();
    this.doc.game.state = inst.state;
    inst.start();
  }

  stopGame() {
    this.timer.reset();
    this.doc.game = null;
    this._instance = null;
  }

  /** pause | resume | extend | advance | again | lobby */
  control(byId, op) {
    this.requireHost(byId);
    const inst = this.instance();
    if (!inst) throw new Error('No game is running');
    switch (op) {
      case 'pause':
        if (!this.timer.pause()) throw new Error('Nothing to pause');
        break;
      case 'resume':
        if (!this.timer.resume()) throw new Error('The timer is not paused');
        break;
      case 'extend':
        if (!this.timer.extend(EXTEND_SECONDS)) throw new Error('No timer is running');
        break;
      case 'advance':
        if (!inst.advanceLabel || !inst.advanceLabel()) throw new Error('Nothing to skip right now');
        this.timer.reset();
        inst.onTimeout();
        break;
      case 'again':
        this.startGame(byId);
        break;
      case 'lobby':
        this.stopGame();
        break;
      default:
        throw new Error('Unknown control');
    }
  }

  gameAction(playerId, action) {
    const inst = this.instance();
    if (!inst) throw new Error('No game is running');
    if (!action || typeof action.type !== 'string') throw new Error('Bad action');
    if (this.doc.game.offline && !this.isHost(playerId)) {
      const allowed = GAMES[this.doc.game.id].offlinePlayerActions || [];
      if (!allowed.includes(action.type)) throw new Error('In offline mode the game master runs the game');
    }
    return inst.onAction(playerId, action) || null;
  }

  // ---------- timer ----------

  /** If the running countdown has reached zero, let the game handle it. Returns true if anything changed. */
  expireIfDue(now = Date.now()) {
    if (!this.timer.due(now)) return false;
    const label = this.timer.t.label;
    this.timer.reset();
    const inst = this.instance();
    if (inst && inst.onExpire) this.safe(() => inst.onExpire(label));
    return true;
  }

  /** Epoch ms when the running countdown ends, or null. */
  deadline() {
    const t = this.timer.t;
    return t.active && !t.paused && t.deadline ? t.deadline : null;
  }

  // ---------- game instance ----------

  /** The running game's logic, bound to its saved JSON state (created once per request). */
  instance() {
    const g = this.doc.game;
    if (!g) return null;
    if (!this._instance) {
      const mod = GAMES[g.id];
      const ctx = this.makeContext(g);
      const factory = g.offline ? mod.createOffline : mod.create;
      this._instance = factory(ctx, g.state || undefined);
    }
    return this._instance;
  }

  makeContext(game) {
    const room = this;
    return {
      playerIds: game.playerIds.slice(),
      offline: game.offline,
      data: room.data,
      timer: room.timer,
      settings: () => room.doc.settings[game.id],
      name: (id) => (room.player(id) ? room.player(id).name : 'Someone who left'),
      inRoom: (id) => room.has(id),
      isHost: (id) => room.isHost(id),
      deck: (key, items) => {
        if (!room.doc.decks[key]) room.doc.decks[key] = { pile: [] };
        return new Deck(items, room.doc.decks[key]);
      },
    };
  }

  safe(fn) {
    try {
      return fn();
    } catch (err) {
      console.error(`[room ${this.code}]`, err);
      return null;
    }
  }

  // ---------- views ----------

  /** Everything one player is allowed to see. */
  viewFor(playerId) {
    const d = this.doc;
    let gameView = null;
    const inst = this.instance();
    if (inst) {
      const g = d.game;
      const isGm = this.isHost(playerId);
      gameView = {
        id: g.id,
        name: GAMES[g.id].name,
        isGm,
        offline: g.offline,
        inGame: g.playerIds.includes(playerId),
        suggestions:
          isGm && inst.suggestions
            ? (this.safe(() => inst.suggestions()) || []).map((x) => ({ id: x.id, label: x.label, applied: d.applied.includes(x.id) }))
            : undefined,
        timer: this.timer.snapshot(),
        advanceLabel: inst.advanceLabel ? inst.advanceLabel() : null,
        ...this.safe(() => inst.viewFor(playerId)),
      };
    }
    return {
      code: d.code,
      rev: d.rev,
      you: playerId,
      hostId: d.hostId,
      isHost: this.isHost(playerId),
      players: d.order.map((id) => {
        const p = d.players[id];
        return { id, name: p.name, connected: this.isConnected(id), score: p.score };
      }),
      selectedGame: d.selectedGame,
      settings: d.settings,
      awards: d.awards.slice(-10),
      mode: d.mode,
      local: !!d.local,
      game: gameView,
      serverNow: Date.now(),
    };
  }
}

function cleanName(raw) {
  return String(raw || '')
    .replace(/[\u0000-\u001f<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME);
}

/** Static info about every game, sent to clients for the lobby and settings UI. */
function catalog() {
  return Object.values(GAMES).map((g) => ({
    id: g.id,
    name: g.name,
    emoji: g.emoji,
    tagline: g.tagline,
    howTo: g.howTo,
    offlineHowTo: g.offlineHowTo || g.howTo,
    minPlayers: g.minPlayers,
    settingsSchema: g.settingsSchema,
  }));
}

module.exports = { Room, newRoomDoc, randomCode, catalog };
