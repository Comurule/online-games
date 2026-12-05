/* Word Game House client: plain JS, no build step. */
(function () {
  'use strict';

  // ---------- identity & persistence ----------

  const LS_ID = 'wgh.playerId';
  const LS_ROOM = 'wgh.room';
  const LS_NAME = 'wgh.name';

  function randomId() {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  let playerId = localStorage.getItem(LS_ID) || randomId();
  localStorage.setItem(LS_ID, playerId);

  const saveRoom = (code) => (code ? localStorage.setItem(LS_ROOM, code) : localStorage.removeItem(LS_ROOM));
  const savedRoom = () => localStorage.getItem(LS_ROOM);

  // ---------- state ----------

  const app = document.getElementById('app');
  const toastEl = document.getElementById('toast');

  let catalog = [];
  let view = null; // latest room state from the server
  let clockOffset = 0; // serverNow - Date.now()
  let connected = false;
  let resuming = !!savedRoom();
  const ui = {
    showSettings: false,
    hideRole: false,
    homeError: '',
    errors: {}, // inline error per form name
    menuFor: null, // player id whose host menu is open
    handoff: null, // GM-only: { id, step: 'cover' | 'show' | 'back' } while a player holds the phone
  };

  /** Set once /api/config says how to connect (GCP server or Vercel's WebSockets). */
  let transport = null;
  let serverDown = false; // true while /api/config can't be reached (offline, or the server is down)
  let roomsOff = ''; // set when the server has no rooms (Vercel without Redis): only GM-only mode is offered
  const offline = () => serverDown || !navigator.onLine;
  let transportReady;
  const ready = new Promise((r) => (transportReady = r));

  // ---------- helpers ----------

  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  let toastTimer = null;
  function toast(msg, bad) {
    toastEl.textContent = msg;
    toastEl.className = 'show' + (bad ? ' bad' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastEl.className = ''), 2600);
  }

  async function emit(event, payload) {
    if (local) return local.emit(event, payload || {});
    if (roomsOff) return { ok: false, error: `${roomsOff} Use 🧑‍⚖️ GM only.` };
    if (!transport && offline()) {
      return { ok: false, error: 'You’re offline. Rooms need a connection, but 🧑‍⚖️ GM only works offline.' };
    }
    if (!transport) await ready; // a tap before the page finished connecting waits for it
    if (!transport) return { ok: false, error: 'Could not connect to the server. Refresh to try again.' };
    return transport.emit(event, payload || {});
  }

  async function act(event, payload, opts) {
    const res = await emit(event, payload);
    if (!res.ok) {
      if (opts && opts.form) setFormError(opts.form, res.error);
      else toast(res.error, true);
    }
    return res;
  }

  function setFormError(form, msg) {
    ui.errors[form] = msg || '';
    const el = document.querySelector(`[data-error="${form}"]`);
    if (el) el.textContent = ui.errors[form];
  }

  const gameInfo = (id) => catalog.find((g) => g.id === id) || { name: id, settingsSchema: {}, howTo: [] };
  const me = () => (view ? view.players.find((p) => p.id === view.you) : null);
  const nameOf = (id) => {
    const p = view && view.players.find((x) => x.id === id);
    return p ? p.name : '?';
  };

  function fmtSeconds(v) {
    if (v === null) return 'Off';
    if (v >= 60 && v % 60 === 0) return `${v / 60} min`;
    if (v >= 60) return `${Math.floor(v / 60)}m ${v % 60}s`;
    return `${v}s`;
  }

  // ---------- transport ----------

  let lastAwardId = null;

  /** Apply a room view from the server, ignoring ones older than what we already show. */
  function applyState(s) {
    if (!s || !s.code) return;
    if (view && view.code === s.code && typeof s.rev === 'number' && typeof view.rev === 'number' && s.rev < view.rev) return;
    clockOffset = s.serverNow - Date.now();
    const prevKey = turnKey(view);
    announceAwards(s);
    view = s;
    if (!s.local) saveRoom(s.code);
    render();
    if (turnKey(view) !== prevKey) autofocus();
  }

  function onKicked() {
    saveRoom(null);
    view = null;
    ui.homeError = 'The game master removed you from the room.';
    render();
  }

  function roomClosed(error) {
    saveRoom(null);
    view = null;
    if (error) ui.homeError = error;
    render();
  }

  function setConnected(v) {
    if (connected === v) return;
    connected = v;
    render();
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error(`Could not load ${src}`));
      document.head.appendChild(s);
    });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** Rejoin the saved room after a refresh. */
  async function resumeSaved() {
    const code = savedRoom();
    if (code) {
      const res = await emit('resume', { code, playerId });
      if (!res.ok) {
        saveRoom(null);
        view = null;
        if (resuming) ui.homeError = res.error;
      }
    }
    resuming = false;
    render();
  }

  /**
   * Socket.IO, for both setups (the config says which):
   *  - GCP (npm start, Cloud Run): one server keeps rooms and runs the timers.
   *  - Vercel (serverless: true): Socket.IO on Vercel's WebSockets. Rooms live in Redis,
   *    so there are no server timers: when a countdown hits zero the browsers send
   *    "tick" (the server checks the deadline). Vercel closes each connection after
   *    a few minutes; we reconnect and resume, and a heartbeat keeps us "online".
   */
  async function socketTransport(cfg) {
    const path = cfg.socketPath || '/socket.io';
    await loadScript(`${path}/socket.io.min.js`);
    const serverless = !!cfg.serverless;
    const socket = io({
      path,
      transports: serverless ? ['websocket'] : ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 500,
    });
    let heartbeatTimer = null;

    const t = {
      needsTick: serverless,
      emit(event, payload) {
        return new Promise((resolve) => {
          socket.timeout(8000).emit(event, payload, (err, res) => {
            if (err) return resolve({ ok: false, error: 'No response from the server. Check your connection.' });
            res = res || { ok: false, error: 'No response' };
            if (res.ok && res.state) applyState(res.state); // serverless replies carry the caller's new view
            if (!res.ok && res.status === 404 && event !== 'join' && event !== 'resume') roomClosed('That room has closed');
            resolve(res);
          });
        });
      },
    };

    async function heartbeat() {
      if (!socket.connected || !view) return;
      const res = await t.emit('heartbeat', {});
      if (!res.ok && (res.status === 404 || res.status === 403)) roomClosed('That room has closed');
    }

    socket.on('connect', () => {
      connected = true;
      resumeSaved();
      if (serverless) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = setInterval(heartbeat, 20000);
      }
    });
    socket.on('disconnect', () => {
      clearInterval(heartbeatTimer);
      // Vercel ends connections on schedule; we reconnect at once, so only show the banner if it takes a while.
      setTimeout(() => !socket.connected && setConnected(false), serverless ? 2500 : 0);
    });
    socket.on('state', applyState);
    socket.on('kicked', onKicked);
    socket.on('replaced', () => toast('You opened this room in another tab.', true));
    if (serverless) {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') heartbeat();
      });
    }
    return t;
  }

  /** Vercel setup only: when the countdown reaches zero, ask the server to apply it (retry if still due). */
  let tickFor = null;
  let tickAt = 0;
  function maybeSendTick() {
    if (local || !transport || !transport.needsTick || !view || !view.game) return;
    const t = view.game.timer;
    if (!t || !t.active || t.off || t.paused || !t.deadline) return;
    if (Date.now() + clockOffset < t.deadline) return;
    const now = Date.now();
    if (tickFor === t.deadline && now - tickAt < 2500) return;
    tickFor = t.deadline;
    tickAt = now;
    // A small random delay so every phone doesn't fire at the same instant.
    setTimeout(() => {
      if (view && view.game && view.game.timer && view.game.timer.deadline === tickFor) emit('tick');
    }, 150 + Math.random() * 400);
  }

  async function boot() {
    const savedLocal = localStorage.getItem(LS_LOCAL);
    if (savedLocal) {
      try {
        await openLocal(JSON.parse(savedLocal));
      } catch (err) {
        console.warn('Could not restore the GM-only room', err);
      }
    }
    let cfg = null;
    for (let wait = 1000; !cfg; wait = Math.min(wait * 2, 10000)) {
      try {
        const r = await fetch('/api/config', { cache: 'no-store' });
        if (r.ok) cfg = await r.json();
      } catch (_) {}
      if (!cfg) {
        if (!serverDown) {
          // No server: say so, and take the game list from GM-only mode's (cached) engine.
          serverDown = true;
          loadEngine()
            .then(({ E }) => catalog.length || (catalog = E.catalog()))
            .catch(() => {})
            .then(() => render());
        }
        await sleep(wait);
      }
    }
    if (serverDown) {
      serverDown = false;
      if (!local) ui.homeError = '';
    }
    catalog = cfg.catalog || [];
    if (cfg.transport === 'none') {
      // No online rooms on this server (e.g. Vercel without Redis): GM-only mode only.
      roomsOff = cfg.reason || 'Online rooms aren’t available here.';
      saveRoom(null);
      resuming = false;
      connected = true;
      transportReady();
      return render();
    }
    try {
      transport = await socketTransport(cfg);
    } catch (err) {
      ui.homeError = err.message;
    }
    transportReady();
    render();
  }

  // ---------- GM-only mode: the whole room runs in this browser ----------

  /**
   * No server and no sockets: the same game rules (public/local/engine.js, built from
   * server/core + server/games) run here, the room is saved in localStorage, and
   * timers are plain setTimeouts. The GM adds players by name and can hand the phone
   * to a player to show them their own screen (their secret, or a form to fill in).
   */
  const LS_LOCAL = 'wgh.local';
  let local = null; // { room, as, timer, emit, publish } while a GM-only room is open
  let enginePromise = null;

  function loadEngine() {
    if (!enginePromise) {
      enginePromise = (async () => {
        await loadScript('/local/engine.js');
        const r = await fetch('/local/content.json');
        if (!r.ok) throw new Error('Could not load the game cards');
        const data = Object.assign(await r.json(), { dictionary: new Set() });
        // Last Letter's dictionary is big: load it in the background (checks start once it's in).
        fetch('/local/dictionary.txt')
          .then((res) => (res.ok ? res.text() : ''))
          .then((text) => text.split('\n').forEach((w) => w && data.dictionary.add(w)))
          .catch(() => {});
        return { E: window.WGHEngine, data };
      })().catch((err) => {
        enginePromise = null;
        throw err;
      });
    }
    return enginePromise;
  }

  async function openLocal(saved, gmName) {
    const { E, data } = await loadEngine();
    if (!catalog.length) catalog = E.catalog();
    const doc = saved || E.newRoomDoc(E.randomCode(), { local: true });
    const room = new E.Room(doc, data, () => true); // everyone is "here": they're in the room with the GM
    if (!saved) room.join(playerId, gmName);
    const s = { room, as: null, timer: null };
    const viewer = () => (s.as && room.has(s.as) ? s.as : doc.hostId);
    s.publish = () => applyState(room.viewFor(viewer()));
    const schedule = () => {
      clearTimeout(s.timer);
      const deadline = room.deadline();
      if (!deadline) return;
      s.timer = setTimeout(() => (room.expireIfDue() ? commit() : schedule()), Math.max(0, deadline - Date.now()) + 5);
    };
    const commit = () => {
      doc.rev = (doc.rev || 0) + 1;
      try {
        localStorage.setItem(LS_LOCAL, JSON.stringify(doc));
      } catch (_) {
        /* storage full or blocked: the game still runs, it just won't survive a refresh */
      }
      s.publish();
      schedule();
    };
    s.emit = async (event, payload) => {
      if (event === 'leave') {
        closeLocal();
        return { ok: true };
      }
      try {
        const out = E.handle(room, viewer(), event, payload);
        commit();
        return { ok: true, ...(out.reply || {}) };
      } catch (err) {
        commit(); // keep the screen in step even if the action was refused
        return { ok: false, error: err.message || 'Something went wrong' };
      }
    };
    local = s;
    room.expireIfDue(); // a countdown may have ended while the page was closed
    commit();
  }

  function closeLocal() {
    if (!local) return;
    clearTimeout(local.timer);
    local = null;
    ui.handoff = null;
    localStorage.removeItem(LS_LOCAL);
    view = null;
    render();
  }

  async function startLocal() {
    const nameEl = document.getElementById('name');
    const name = (nameEl.value || '').trim();
    if (!name) {
      ui.homeError = 'Enter your name first (you’ll be the game master)';
      nameEl.focus();
      return render();
    }
    localStorage.setItem(LS_NAME, name);
    try {
      await openLocal(null, name);
      ui.homeError = '';
    } catch (err) {
      ui.homeError = err.message || 'Could not start GM-only mode';
      render();
    }
  }

  /** Hand the phone to a player: cover → their screen → cover → back to the GM. */
  function handoff(step, id) {
    if (!local) return;
    if (step === 'start') ui.handoff = { id, step: 'cover' };
    else if (step === 'reveal') {
      ui.handoff = { id: ui.handoff.id, step: 'show' };
      local.as = ui.handoff.id;
      local.publish();
    } else if (step === 'done') {
      ui.handoff = { id: ui.handoff.id, step: 'back' };
      local.as = null; // the GM's screen stays hidden until the GM taps
    } else if (step === 'gm') {
      ui.handoff = null;
      local.publish();
    }
    render();
  }

  function handoffCover() {
    const h = ui.handoff;
    if (h.step === 'cover') {
      return `<div class="hero handoff"><div class="logo">📱</div>
        <h1>Hand the phone to ${esc(nameOf(h.id))}</h1>
        <p class="muted">Only ${esc(nameOf(h.id))} should look at the next screen.</p>
        <button class="big primary" data-click="handoff" data-step="reveal">I’m ${esc(nameOf(h.id))}: show my screen</button>
        <div class="spacer"></div>
        <button class="ghost" data-click="handoff" data-step="gm">Cancel</button></div>`;
    }
    const gm = view && view.players.find((p) => p.id === (local && local.room.doc.hostId));
    return `<div class="hero handoff"><div class="logo">🧑‍⚖️</div>
      <h1>Give the phone back to ${esc(gm ? gm.name : 'the game master')}</h1>
      <p class="muted">The game master’s screen shows every secret.</p>
      <button class="big primary" data-click="handoff" data-step="gm">I’m the game master</button></div>`;
  }

  /** GM-only, during a game: buttons to show a player their own screen. */
  function handoffBar(g) {
    if (!view.local || !g.isGm || g.phase === 'over') return '';
    const ids = (g.order || []).map((o) => o.id).filter(Boolean);
    const players = view.players.filter((p) => p.id !== view.hostId && (!ids.length || ids.includes(p.id)));
    return `<div class="card flat"><div class="muted small">📱 Show a player their screen (their secret, or something to type):</div>
      <div class="row wrap" style="margin-top:8px">${players
        .map((p) => `<button class="chip" data-click="handoff" data-step="start" data-id="${p.id}">${esc(p.name)}</button>`)
        .join('')}</div></div>`;
  }

  /** Toast new GM awards to everyone (skipped on first load). */
  function announceAwards(s) {
    const list = s.awards || [];
    const newest = list.length ? list[list.length - 1].id : 0;
    if (lastAwardId !== null && newest > lastAwardId) {
      const fresh = list.filter((a) => a.id > lastAwardId);
      const text = fresh
        .slice(-4)
        .map((a) => `${a.name} ${a.points > 0 ? '+' : ''}${a.points}`)
        .join(', ');
      toast(`🏅 ${text}${fresh.length > 4 ? '…' : ''}`);
    }
    lastAwardId = newest;
  }

  /** Changes whenever it becomes someone's turn, so we only autofocus then. */
  function turnKey(v) {
    if (!v || !v.game) return '';
    const g = v.game;
    return [g.id, g.phase, g.currentId, g.wordCount, (g.words || []).length, g.index].join('|');
  }

  function autofocus() {
    const el = document.querySelector('[data-autofocus]');
    if (el && document.activeElement !== el) el.focus({ preventScroll: false });
  }

  // ---------- rendering ----------

  /** Re-render the whole app, keeping typed text and focus in [data-keep] fields. */
  function render() {
    const kept = {};
    let focusKey = null;
    let sel = null;
    document.querySelectorAll('[data-keep]').forEach((el) => {
      kept[el.dataset.keep] = el.value;
      if (document.activeElement === el) {
        focusKey = el.dataset.keep;
        try {
          sel = [el.selectionStart, el.selectionEnd];
        } catch (_) {
          sel = null;
        }
      }
    });

    app.innerHTML =
      local && ui.handoff && ui.handoff.step !== 'show' ? handoffCover() : view ? roomScreen() : homeScreen();

    document.querySelectorAll('[data-keep]').forEach((el) => {
      const k = el.dataset.keep;
      if (kept[k] !== undefined && !el.dataset.fresh) el.value = kept[k];
      if (k === focusKey) {
        el.focus({ preventScroll: true });
        if (sel) {
          try {
            el.setSelectionRange(sel[0], sel[1]);
          } catch (_) {
            /* not a text field */
          }
        }
      }
    });
    tick();
  }

  // ---------- install as an app (works offline) ----------

  let installPrompt = null; // Chrome/Edge/Android: the saved "install" prompt
  const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('Offline support unavailable', err)));
  }
  addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installPrompt = e;
    if (!view) render();
  });
  addEventListener('appinstalled', () => {
    installPrompt = null;
    toast('Installed! Open it from your home screen 🎲');
    if (!view) render();
  });
  addEventListener('online', () => render());
  addEventListener('offline', () => render());

  function installCard() {
    if (isStandalone()) return '';
    if (installPrompt) {
      return `<div class="card flat center"><button class="big" data-click="install">📲 Install the app</button>
        <p class="muted small" style="margin:6px 0 0">Opens like an app, and 🧑‍⚖️ GM only works with no connection.</p></div>`;
    }
    if (isIos()) {
      return `<p class="center muted small">📲 To install: tap <b>Share</b> → <b>Add to Home Screen</b>. 🧑‍⚖️ GM only then works with no connection.</p>`;
    }
    return '';
  }

  async function install() {
    if (!installPrompt) return;
    const p = installPrompt;
    installPrompt = null;
    p.prompt();
    await p.userChoice.catch(() => null);
    render();
  }

  function homeScreen() {
    const params = new URLSearchParams(location.search);
    const code = params.get('room') || '';
    const name = localStorage.getItem(LS_NAME) || '';
    if (resuming) return `<div class="hero"><div class="logo">🎲</div><p>Reconnecting…</p></div>`;
    return `
      <div class="hero">
        <div class="logo">🎲</div>
        <h1>Word Game House</h1>
        <p>${roomsOff ? 'Party word games for friends, run from the game master’s phone.' : 'Party word games for friends. Everyone plays on their own phone.'}</p>
      </div>
      ${
        offline()
          ? '<div class="offline-banner">📴 Can’t reach the server. Rooms need a connection; 🧑‍⚖️ GM only works without one.</div>'
          : connected
            ? ''
            : '<div class="offline-banner">Connecting to the server…</div>'
      }
      <div class="card stack">
        <div>
          <label for="name">Your name</label>
          <input id="name" data-keep="name" maxlength="20" autocomplete="nickname" placeholder="e.g. Ada" value="${esc(name)}">
        </div>
        ${
          roomsOff
            ? ''
            : `<form data-form="join" class="stack">
          <label for="code">Room code</label>
          <div class="row">
            <input id="code" class="code grow" data-keep="code" maxlength="4" autocomplete="off" autocapitalize="characters" placeholder="ABCD" value="${esc(code)}">
            <button class="primary" type="submit">Join</button>
          </div>
        </form>
        <div class="divider">or</div>
        <button class="big" data-click="create">✨ Create a new room</button>`
        }
        <button class="big ${roomsOff ? 'primary' : 'ghost'}" data-click="local">🧑‍⚖️ ${roomsOff ? 'Start: GM only' : 'GM only: just this phone'}</button>
        <p class="muted small center" style="margin:0">${roomsOff ? 'You’re the game master: add' : 'No room code and no phones for the players: you add'} the players’ names and run every game out loud from this device.</p>
        ${roomsOff ? `<p class="muted small center" style="margin:0">ℹ️ ${esc(roomsOff)} Rooms where everyone plays on their own phone will appear here once they are.</p>` : ''}
        <div class="error" data-error="home">${esc(ui.homeError)}</div>
      </div>
      <p class="center muted small" style="margin-top:16px">Games: ${catalog.map((g) => `${g.emoji} ${esc(g.name)}`).join(' · ')}</p>
      ${installCard()}
    `;
  }

  function roomScreen() {
    const g = view.game;
    return `
      ${connected || view.local ? '' : '<div class="offline-banner">Reconnecting…</div>'}
      ${local && ui.handoff && ui.handoff.step === 'show' ? `<div class="handoff-bar"><span class="grow">📱 ${esc(nameOf(ui.handoff.id))}’s screen</span><button class="primary" data-click="handoff" data-step="done">✋ Done</button></div>` : ''}
      <div class="topbar">
        <div class="title grow">${g ? `${esc(gameInfo(g.id).emoji)} ${esc(g.name)}` : '🎲 Lobby'}</div>
        ${
          view.local
            ? '<span class="roomcode" title="Everything runs on this device">🧑‍⚖️ GM only</span>'
            : `<button class="roomcode" data-click="share" title="Share the room link">${esc(view.code)} 🔗</button>`
        }
      </div>
      ${g ? gameScreen(g) : lobbyScreen()}
    `;
  }

  // ---------- lobby ----------

  function lobbyScreen() {
    const info = gameInfo(view.selectedGame);
    const online = view.players.filter((p) => p.connected && p.id !== view.hostId).length;
    const host = view.isHost;
    return `
      <div class="card">
        <div class="row"><h2 class="grow">${view.local ? `Players (${online})` : `Players (${online} online)`}</h2></div>
        ${host ? '<p class="muted small">🧑‍⚖️ You’re the game master: the umpire. You don’t play. You see every secret and give the points.</p>' : ''}
        ${playersList()}
        ${
          view.local
            ? `<form data-form="addPlayer" class="row" style="margin-top:10px">
                 <input class="grow" data-keep="addPlayer" maxlength="20" autocomplete="off" placeholder="Add a player’s name" enterkeyhint="done">
                 <button class="primary" type="submit">＋ Add</button>
               </form>
               <div class="error" data-error="addPlayer">${esc(ui.errors.addPlayer || '')}</div>`
            : `<p class="muted small" style="margin:10px 0 0">Friends join with code <b>${esc(view.code)}</b>, or tap the code above to share a link.</p>`
        }
      </div>

      ${
        view.local
          ? `<div class="card"><h2>Play mode</h2><p class="muted small" style="margin:0">🧑‍⚖️ <b>GM only</b>: this device runs everything and nothing goes online. Play out loud; when a player needs to see a secret (the spy’s card) or type something (a Who Said That? confession), hand them the phone from the game screen.</p></div>`
          : `<div class="card">
        <h2>Play mode</h2>
        <div class="row">
          <button class="grow ${view.mode === 'online' ? 'primary' : 'ghost'}" data-click="mode" data-mode="online" ${host ? '' : 'disabled'}>📱 Online</button>
          <button class="grow ${view.mode === 'offline' ? 'primary' : 'ghost'}" data-click="mode" data-mode="offline" ${host ? '' : 'disabled'}>🗣 Offline</button>
        </div>
        <p class="muted small" style="margin:8px 0 0">${
          view.mode === 'offline'
            ? 'In person: everyone plays out loud and the game master runs the game. Phones only watch (and show your secrets).'
            : 'Everyone plays on their own phone: typing words, voting and taking turns.'
        }</p>
      </div>`
      }

      <div class="card">
        <h2>${host ? 'Pick a game' : 'Games'}</h2>
        <div class="games">
          ${catalog
            .map(
              (c) => `
            <button class="gamecard ${c.id === view.selectedGame ? 'selected' : ''}" data-click="pick" data-game="${c.id}" ${host ? '' : 'disabled'}>
              <span class="emoji">${c.emoji}</span>
              <span class="name">${esc(c.name)}</span>
              <span class="tag">${esc(c.tagline)}</span>
              <span class="tag">${c.minPlayers}+ players</span>
            </button>`
            )
            .join('')}
        </div>
      </div>

      <div class="card">
        <h2>${info.emoji} ${esc(info.name)}</h2>
        ${view.local ? '<p class="muted small">🧑‍⚖️ GM-only (in person) version</p>' : view.mode === 'offline' ? '<p class="muted small">🗣 Offline version</p>' : ''}
        <ul class="howto">${(view.mode === 'offline' ? info.offlineHowTo || info.howTo : info.howTo).map((h) => `<li>${esc(h)}</li>`).join('')}</ul>
      </div>

      <div class="card">
        <div class="row"><h2 class="grow">⏱ Timers &amp; settings</h2>
          ${host ? `<button class="chip ghost" data-click="resetSettings">Reset</button>` : ''}
        </div>
        ${host ? '' : '<p class="muted small">Set by the game master.</p>'}
        ${settingsPanel(view.selectedGame)}
      </div>

      <div class="spacer"></div>
      ${
        host
          ? `<button class="big primary" data-click="start" ${online < info.minPlayers ? 'disabled' : ''}>
               ▶ Start ${esc(info.name)}
             </button>
             ${online < info.minPlayers ? `<p class="center muted small">Needs ${info.minPlayers}+ players ${view.local ? '' : 'online '}(the game master doesn’t count).</p>` : ''}`
          : `<p class="center muted">Waiting for <b>${esc(nameOf(view.hostId))}</b> (game master) to start…</p>`
      }
      <div class="spacer"></div>
      ${
        view.local
          ? '<button class="ghost big" data-click="leave" data-confirm="End this GM-only session? Players and scores are deleted.">End session</button>'
          : '<button class="ghost big" data-click="leave">Leave room</button>'
      }
    `;
  }

  function playersList() {
    const sorted = view.players
      .filter((p) => p.id !== view.hostId)
      .sort((a, b) => b.score - a.score);
    const gm = view.players.find((p) => p.id === view.hostId);
    if (gm) sorted.unshift(gm);
    return `<div class="players">${sorted
      .map((p) => {
        const isMe = p.id === view.you;
        const isGm = p.id === view.hostId;
        const menu =
          view.isHost && !isMe
            ? ui.menuFor === p.id
              ? `<div class="menu">
                   ${view.game || view.local ? '' : `<button class="chip" data-click="makeHost" data-id="${p.id}">Make GM</button>`}
                   <button class="chip bad" data-click="kick" data-id="${p.id}">Remove</button>
                   <button class="chip ghost" data-click="menu" data-id="">✕</button>
                 </div>`
              : `<button class="chip ghost" data-click="menu" data-id="${p.id}" aria-label="Manage ${esc(p.name)}">⋯</button>`
            : '';
        return `<div class="player ${p.connected ? '' : 'offline'} ${isMe ? 'me' : ''}">
          ${view.local ? '' : `<span class="dot" title="${p.connected ? 'online' : 'offline'}"></span>`}
          <span class="name grow">${esc(p.name)}${isMe ? ' <span class="muted small">(you)</span>' : ''}</span>
          ${isGm ? '<span class="badge gm">GM · umpire</span>' : `<span class="score">${p.score}</span>`}
          ${menu}
        </div>`;
      })
      .join('')}</div>`;
  }

  // ---------- settings ----------

  function presetsFor(def) {
    const snap = (v) => Math.min(def.max, Math.max(def.min, Math.round(v / def.step) * def.step));
    const vals = new Set([def.min, snap(def.default / 2), def.default, snap(def.default * 2), def.max].map(snap));
    return [...vals].sort((a, b) => a - b);
  }

  function settingsPanel(gameId) {
    const schema = gameInfo(gameId).settingsSchema || {};
    const values = view.settings[gameId] || {};
    const host = view.isHost;
    return `<div class="settings">${Object.entries(schema)
      .filter(([, def]) => !def.mode || def.mode === view.mode)
      .map(([key, def]) => {
        const v = values[key];
        if (def.type === 'bool') {
          return `<div class="setting"><span class="grow">${esc(def.label)}</span>
            <button class="toggle ${v ? 'on' : ''}" data-click="setting" data-key="${key}" data-value="${v ? 'false' : 'true'}" ${host ? '' : 'disabled'}>${v ? 'On' : 'Off'}</button></div>`;
        }
        const isTimer = def.type === 'timer';
        const off = isTimer && v === null;
        const shown = isTimer ? fmtSeconds(v) : String(v);
        const base = off ? def.default : v;
        const dec = Math.max(def.min, base - def.step);
        const inc = Math.min(def.max, base + def.step);
        const stepper = `<div class="stepper">
            <button data-click="setting" data-key="${key}" data-value="${dec}" ${host && (off || v > def.min) ? '' : 'disabled'} aria-label="Less">−</button>
            <span class="val">${esc(shown)}</span>
            <button data-click="setting" data-key="${key}" data-value="${inc}" ${host && (off || v < def.max) ? '' : 'disabled'} aria-label="More">+</button>
          </div>`;
        const presets =
          isTimer && host
            ? `<div class="presets">${presetsFor(def)
                .map((p) => `<button class="${v === p ? 'on' : ''}" data-click="setting" data-key="${key}" data-value="${p}">${fmtSeconds(p)}</button>`)
                .join('')}
                <button class="${off ? 'on' : ''}" data-click="setting" data-key="${key}" data-value="off">Off</button></div>`
            : '';
        const hint = isTimer ? `<div class="muted small">${def.min}–${def.max}s${off ? ' · no limit, the GM moves things on' : ''}</div>` : `<div class="muted small">${def.min}–${def.max}</div>`;
        return `<div class="setting"><div class="grow">${esc(def.label)}${hint}</div>${stepper}${presets}</div>`;
      })
      .join('')}</div>`;
  }

  // ---------- in-game chrome ----------

  function gameScreen(g) {
    const over = g.phase === 'over';
    return `
      ${timerBox(g.timer)}
      ${view.isHost ? gmBar(g) : ''}
      ${view.isHost && ui.showSettings ? `<div class="card"><h3>⏱ Timers (apply from the next turn)</h3>${settingsPanel(g.id)}</div><div class="spacer"></div>` : ''}
      ${g.inGame === false && !g.isGm && !over ? '<div class="card flat center muted">You joined mid-game, so you’re watching this round. You’ll be in the next one!</div><div class="spacer"></div>' : ''}
      ${
        g.offline && !over
          ? `<div class="offline-note">${view.local ? '🧑‍⚖️ GM only' : '🗣 Offline'}: play out loud${g.isGm ? '. You run the game' : '. The game master runs the game'}</div>`
          : ''
      }
      ${handoffBar(g)}
      ${(g.offline && offlineRenderers[g.id] ? offlineRenderers[g.id] : renderers[g.id])(g)}
      ${g.isGm ? scorePanel(g) : ''}
      ${over ? endButtons() : ''}
      <div class="spacer"></div>
      ${g.isGm ? '' : `<details class="card flat"><summary class="muted">Scores &amp; players</summary><div class="spacer"></div>${playersList()}</details>`}
    `;
  }

  /** GM-only: give points every turn. Players whose turn it is are listed first. */
  function scorePanel(g) {
    const focus = new Set([g.currentId, g.giverId, g.seatedId].filter(Boolean));
    const players = view.players
      .filter((p) => p.id !== view.hostId)
      .sort((a, b) => (focus.has(b.id) ? 1 : 0) - (focus.has(a.id) ? 1 : 0));
    const sugg = (g.suggestions || [])
      .map((x) => `<button class="${x.applied ? '' : 'good'}" data-click="suggest" data-id="${esc(x.id)}" ${x.applied ? 'disabled' : ''}>${x.applied ? '✓ ' : '🏅 '}${esc(x.label)}</button>`)
      .join('');
    return `<div class="spacer"></div><div class="card score-panel">
      <h3>🏅 Give points</h3>
      ${sugg ? `<div class="suggestions">${sugg}</div>` : '<p class="muted small">Tap to give or take points at any time.</p>'}
      <div class="players">${players
        .map(
          (p) => `<div class="player ${p.connected ? '' : 'offline'} ${focus.has(p.id) ? 'me' : ''}">
          <span class="name grow">${esc(p.name)}${focus.has(p.id) ? ' <span class="badge">now</span>' : ''}</span>
          <span class="score">${p.score}</span>
          <span class="pts">${[-1, 1, 2, 3]
            .map((n) => `<button class="chip ${n < 0 ? 'bad' : ''}" data-click="award" data-id="${p.id}" data-points="${n}">${n > 0 ? '+' : '−'}${Math.abs(n)}</button>`)
            .join('')}</span>
        </div>`
        )
        .join('')}</div>
    </div>`;
  }

  function endButtons() {
    if (!view.isHost) return `<p class="center muted" style="margin-top:12px">Waiting for the game master…</p>`;
    return `<div class="spacer"></div><div class="row">
      <button class="primary grow" data-click="control" data-op="again">🔁 Play again</button>
      <button class="ghost grow" data-click="control" data-op="lobby">🏠 Lobby</button>
    </div>`;
  }

  function gmBar(g) {
    const t = g.timer;
    const running = t.active && !t.off && !t.paused && t.deadline;
    return `<div class="gmbar">
      <span class="lbl">Game master</span>
      ${running ? `<button data-click="control" data-op="pause">⏸ Pause</button>` : ''}
      ${t.paused ? `<button class="primary" data-click="control" data-op="resume">▶ Resume</button>` : ''}
      ${running || t.paused ? `<button data-click="control" data-op="extend">+10s</button>` : ''}
      ${g.advanceLabel ? `<button data-click="control" data-op="advance">⏭ ${esc(g.advanceLabel)}</button>` : ''}
      <button data-click="toggleSettings">⚙ Timers</button>
      ${g.phase !== 'over' ? `<button class="ghost" data-click="control" data-op="lobby" data-confirm="End this game and go back to the lobby?">✕ End</button>` : ''}
    </div>`;
  }

  function timerBox(t) {
    if (!t || !t.active) return '';
    if (t.off) return `<div class="timer"><div class="label">No time limit</div></div>`;
    return `<div class="timer" data-timer><div class="num">--</div><div class="label">${esc(t.label || '')}</div><div class="bar"><div class="fill"></div></div></div>`;
  }

  /** Updates the countdown without re-rendering (runs ~10×/s). */
  function tick() {
    maybeSendTick();
    const el = document.querySelector('[data-timer]');
    if (!el || !view || !view.game) return;
    const t = view.game.timer;
    const remaining = t.paused ? t.remainingMs : Math.max(0, t.deadline - (Date.now() + clockOffset));
    const secs = remaining / 1000;
    el.querySelector('.num').textContent = t.paused ? `⏸ ${Math.ceil(secs)}` : secs < 10 ? secs.toFixed(1) : String(Math.ceil(secs));
    const pct = t.durationMs ? Math.max(0, Math.min(100, (remaining / t.durationMs) * 100)) : 0;
    el.querySelector('.fill').style.width = pct + '%';
    el.classList.toggle('paused', !!t.paused);
    el.classList.toggle('urgent', !t.paused && (secs <= 3 || pct < 25));
  }
  setInterval(tick, 100);

  // ---------- game screens ----------

  const waitingFor = (name) => `<div class="banner"><div class="muted">Waiting for</div><div class="big" style="font-size:2rem">${esc(name)}</div></div>`;

  function wordForm(form, placeholder, button, opts) {
    const o = opts || {};
    return `<form data-form="${form}" class="stack">
      <div class="row">
        <input class="grow" data-keep="${form}" ${o.focus ? 'data-autofocus' : ''} maxlength="${o.max || 30}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="${esc(placeholder)}" enterkeyhint="send">
        <button class="primary" type="submit">${esc(button)}</button>
      </div>
      <div class="error" data-error="${form}">${esc(ui.errors[form] || '')}</div>
    </form>`;
  }

  const renderers = {
    lastLetter(g) {
      const chips = g.order
        .map((p) => `<span class="pchip ${p.id === g.currentId ? 'now' : ''} ${p.alive ? '' : 'out'}">${esc(p.name)}</span>`)
        .join('');
      if (g.phase === 'over') {
        return `<div class="banner win"><div>🏆 Winner</div><div class="big">${esc(g.winner || 'Nobody')}</div><div>${g.wordCount} words played</div></div>
          <div class="card"><h3>Knocked out</h3><ul class="list">${g.out
            .slice()
            .reverse()
            .map((o) => `<li><b>${esc(o.name)}</b> <span class="muted">${esc(o.reason)}</span></li>`)
            .join('')}</ul></div>
          ${chainCard(g)}`;
      }
      const letter = g.letter ? g.letter.toUpperCase() : null;
      return `
        <div class="banner ${g.myTurn ? 'turn' : ''}">
          <div>${g.myTurn ? '🎯 Your turn! Start with' : `${esc(nameOf(g.currentId))} needs a word starting with`}</div>
          <div class="big">${letter ? esc(letter) : 'Any letter!'}</div>
        </div>
        <div class="spacer"></div>
        ${g.myTurn ? wordForm('word', letter ? `${letter}…` : 'Any word', 'Go', { focus: true }) : ''}
        ${g.isGm && g.words.length ? `<button class="big bad" data-click="action" data-type="rejectLast" data-confirm="Reject “${esc(g.words[g.words.length - 1].word)}”? ${esc(g.words[g.words.length - 1].name)} will be knocked out.">❌ Reject “${esc(g.words[g.words.length - 1].word)}” (${esc(g.words[g.words.length - 1].name)} is out)</button><div class="spacer"></div>` : ''}
        <div class="card flat"><div class="pchips">${chips}</div></div>
        ${chainCard(g)}`;
    },

    oneWordStory(g) {
      const host = view.isHost;
      if (g.phase === 'writing') {
        const words = g.words.map((w, i) => (i === g.words.length - 1 ? `<span class="last" title="${esc(w.name)}">${esc(w.word)}</span>` : esc(w.word))).join(' ');
        return `
          <div class="card"><div class="story">${words || '<span class="muted">The story starts here…</span>'}</div>
            <p class="muted small" style="margin-top:10px">${g.words.length} / ${g.maxWords} words</p></div>
          <div class="spacer"></div>
          ${g.myTurn ? `<div class="banner turn"><b>✍️ Your word!</b></div><div class="spacer"></div>${wordForm('story', 'one word', 'Add', { focus: true })}` : waitingFor(nameOf(g.currentId))}
          ${!g.myTurn && g.nextName ? `<p class="center muted small">Next up: ${esc(g.nextName)}</p>` : ''}
          ${host ? `<div class="spacer"></div><button class="big" data-click="action" data-type="theEnd">📕 The End</button>` : ''}`;
      }
      if (g.phase === 'ended') {
        const last = g.stories[g.stories.length - 1];
        return `
          <div class="card"><h3>📖 Story #${g.stories.length}</h3><div class="story">${last ? esc(last.text) : '<span class="muted">(empty story)</span>'}</div></div>
          <div class="spacer"></div>
          ${
            host
              ? `<div class="row"><button class="primary grow" data-click="action" data-type="newStory">✍️ New story</button>
                 <button class="grow" data-click="action" data-type="openVoting" ${g.stories.length < 2 ? 'disabled' : ''}>🗳 Vote funniest</button></div>
                 ${g.stories.length < 2 ? '<p class="center muted small">Write at least 2 stories to vote.</p>' : ''}`
              : '<p class="center muted">The game master picks what’s next…</p>'
          }`;
      }
      if (g.phase === 'voting') {
        return `<h2>🗳 Which story was funniest?</h2><p class="muted">${g.isGm ? 'Players are voting. ' : ''}${g.votesIn}/${g.voterCount} voted</p>
          ${g.stories
            .map(
              (st, i) => `<button class="card storycard ${g.myVote === i ? 'selected' : ''}" data-click="action" data-type="vote" data-story="${i}" ${g.isGm ? 'disabled' : ''}>
              <b>#${i + 1}</b> ${esc(st.text)}</button>`
            )
            .join('')}`;
      }
      // results
      const r = g.result || { winners: [], counts: {} };
      return `<div class="banner win"><div>😂 Funniest story</div><div class="big" style="font-size:1.6rem">${r.winners.length ? r.winners.map((i) => '#' + (i + 1)).join(' & ') : 'No votes'}</div><div class="small">${g.isGm ? 'Give the points below' : 'The game master gives the points'}</div></div>
        ${g.stories
          .map(
            (st, i) => `<div class="card storycard ${r.winners.includes(i) ? 'win' : ''}"><b>#${i + 1}</b>${g.offline ? '' : ` · ${r.counts[i] || 0} vote(s)`}<div class="story" style="font-size:1rem;margin-top:6px">${esc(st.text)}</div>
            <div class="muted small">by ${esc(st.authors.join(', '))}</div></div>`
          )
          .join('')}
        ${host ? '<div class="spacer"></div><button class="big primary" data-click="action" data-type="newStory">✍️ Another story</button>' : ''}`;
    },

    spy(g) {
      const roleCard = g.isGm
        ? `<div class="banner" data-click="toggleRole" style="cursor:pointer">
            <div class="small">🧑‍⚖️ Umpire’s eyes only · ${ui.hideRole ? 'tap to show' : 'tap to hide'}</div>
            <div class="${ui.hideRole ? 'reveal-blur' : ''}"><div>Word: <b style="font-size:1.6rem">${esc(g.word)}</b> <span class="small">(${esc(g.category)})</span></div>
            <div>Spy: <b style="font-size:1.4rem">🕵️ ${esc(g.spyName)}</b></div></div></div><div class="spacer"></div>`
        : g.inGame
        ? `<div class="banner ${g.isSpy ? 'spy' : ''}" data-click="toggleRole" style="cursor:pointer">
            <div class="small">${ui.hideRole ? 'Tap to show your role' : 'Tap to hide'}</div>
            <div class="${ui.hideRole ? 'reveal-blur' : ''}">
              ${g.isSpy ? `<div class="big" style="font-size:2rem">🕵️ You are the SPY</div><div>Category: <b>${esc(g.category)}</b>. Blend in!</div>` : `<div>The secret word is</div><div class="big" style="font-size:2.2rem">${esc(g.word)}</div><div class="small">Category: ${esc(g.category)}</div>`}
            </div></div><div class="spacer"></div>`
        : `<div class="card flat center">Category: <b>${esc(g.category)}</b></div><div class="spacer"></div>`;

      const clues = g.clues.length
        ? `<div class="card"><h3>Clues</h3><ul class="list">${g.clues
            .slice()
            .reverse()
            .map((c) => `<li><b>${esc(c.name)}</b><span class="grow"></span>${c.text ? esc(c.text) : '<span class="muted">said it out loud</span>'}</li>`)
            .join('')}</ul></div>`
        : '';

      if (g.phase === 'clues') {
        return `${roleCard}
          <p class="center muted">Round ${g.round} of ${g.rounds}</p>
          ${
            g.myTurn
              ? `<div class="banner turn"><b>🗣 Your turn: say a word close to the secret word</b></div><div class="spacer"></div>
                 ${wordForm('clue', 'Type it (optional) or just say it', 'Done', { focus: true, max: 40 })}`
              : waitingFor(nameOf(g.currentId))
          }
          ${g.inGame || g.isGm ? '<div class="spacer"></div><button class="big bad" data-click="action" data-type="callVote" data-confirm="Stop the clues and vote now?">🚨 Call a vote</button>' : ''}
          <div class="spacer"></div>${clues}`;
      }
      if (g.phase === 'voting') {
        return `${roleCard}
          <h2>🗳 Who is the spy?</h2>
          <p class="muted">${g.calledBy ? `${esc(g.calledBy)} called a vote. ` : ''}${g.votesIn}/${g.voterCount} voted</p>
          ${
            g.inGame
              ? `<div class="vote-grid">${g.players
                  .filter((p) => p.id !== view.you)
                  .map((p) => `<button class="${g.myVote === p.id ? 'selected primary' : ''}" data-click="action" data-type="vote" data-target="${p.id}">${esc(p.name)}</button>`)
                  .join('')}</div>`
              : ''
          }
          ${g.isGm ? `<div class="card"><h3>Votes so far</h3><ul class="list">${g.voteDetail.length ? g.voteDetail.map((v) => `<li><b>${esc(v.voter)}</b><span class="grow"></span>→ ${esc(v.target)}${v.target === g.spyName ? ' 🎯' : ''}</li>`).join('') : '<li class="muted">No votes yet</li>'}</ul></div>` : ''}
          <div class="spacer"></div>${clues}`;
      }
      if (g.phase === 'spyGuess' && g.isGm) {
        return `${roleCard}
          <div class="banner spy"><div class="big" style="font-size:1.8rem">🎯 ${esc(g.accused)} was caught!</div><div>Judge the spy’s guess at the word.</div></div>
          <div class="spacer"></div>
          <div class="card center">${
            g.guess
              ? `<div class="muted">The spy typed</div><div class="big" style="font-size:2rem;font-weight:900">${esc(g.guess)}</div>
                 <div class="small ${g.guessMatches ? '' : 'muted'}">${g.guessMatches ? '✅ Matches the word exactly' : `Doesn’t match “${esc(g.word)}” exactly. Your call.`}</div>`
              : '<div class="muted">Waiting for the spy to type a guess, or listen for it out loud.</div>'
          }</div><div class="spacer"></div>
          <div class="row"><button class="good grow big" data-click="judge" data-correct="true">✅ Correct</button><button class="bad grow big" data-click="judge" data-correct="false">❌ Wrong</button></div>
          <div class="spacer"></div>${clues}`;
      }
      if (g.phase === 'spyGuess') {
        return `${roleCard}
          <div class="banner spy"><div class="big" style="font-size:1.8rem">🎯 ${esc(g.accused)} was caught!</div><div>${g.isSpy ? 'Guess the word to steal the win.' : 'They’re guessing the word to steal the win…'}</div></div>
          <div class="spacer"></div>
          ${g.isSpy && !g.guess ? wordForm('guess', `What's the secret word? (${g.category})`, 'Guess', { focus: true, max: 40 }) : ''}
          ${g.guess ? `<div class="card center">The spy guessed <b>${esc(g.guess)}</b>. The game master is judging…</div><div class="spacer"></div>` : ''}
          ${clues}`;
      }
      const o = g.outcome;
      const iWon = (o.winner === 'spy' && g.isSpy) || (o.winner === 'group' && g.inGame && !g.isSpy);
      return `<div class="banner ${o.winner === 'none' ? '' : iWon ? 'win' : 'lose'}">
          <div class="big" style="font-size:1.8rem">${o.winner === 'spy' ? '🕵️ The spy wins!' : o.winner === 'group' ? '🎉 The group wins!' : 'Game over'}</div>
          <div>${esc(o.reason)}</div></div>
        <div class="card"><ul class="list">
          <li>The spy was <span class="grow"></span><b>${esc(o.spyName)}</b></li>
          <li>The word was <span class="grow"></span><b>${esc(g.word)}</b> <span class="muted small">(${esc(g.category)})</span></li>
          ${o.guess ? `<li>Spy’s guess <span class="grow"></span><b>${esc(o.guess)}</b></li>` : ''}
          ${o.votes.map((v) => `<li>${esc(v.name)}<span class="grow"></span>${v.n} vote(s)</li>`).join('')}
        </ul></div>${clues}`;
    },

    whoSaidThat(g) {
      if (g.phase === 'writing' && g.isGm) {
        return `<div class="banner">✍️ Players are writing (${g.submitted}/${g.total})</div><div class="spacer"></div>
          <div class="card"><h3>🧑‍⚖️ Confessions (umpire only)</h3><ul class="list">${g.gmSubmissions
            .map((x) => `<li><b>${esc(x.name)}</b><span class="grow">${x.text ? esc(x.text) : '<span class="muted">still writing…</span>'}</span></li>`)
            .join('')}</ul></div>`;
      }
      if (g.phase === 'writing') {
        if (!g.inGame) return `<div class="banner">✍️ Everyone is writing… (${g.submitted}/${g.total})</div>`;
        return `
          <h2>🤫 Write a confession</h2>
          <p class="muted">Something funny, embarrassing or unexpected about <b>you</b>. Nobody will see who wrote it.</p>
          ${g.prompt ? `<div class="card flat row"><span class="grow">💡 ${esc(g.prompt)}</span><button class="chip ghost" data-click="action" data-type="newPrompt">🔄</button></div><div class="spacer"></div>` : ''}
          <form data-form="confess" class="stack">
            <textarea data-keep="confess" ${g.mySubmission ? '' : 'data-autofocus'} maxlength="${g.maxLen}" placeholder="I once…">${esc(g.mySubmission || '')}</textarea>
            <div class="error" data-error="confess">${esc(ui.errors.confess || '')}</div>
            <button class="big primary" type="submit">${g.mySubmission ? '✏️ Update' : '🤐 Submit secretly'}</button>
          </form>
          <p class="center muted">${g.mySubmission ? '✓ Submitted. You can edit until time’s up. ' : ''}${g.submitted}/${g.total} submitted</p>`;
      }
      if (g.phase === 'voting' || g.phase === 'reveal') {
        const gmCard = g.isGm
          ? `<div class="card"><h3>🧑‍⚖️ Written by ${esc(g.gmAuthor)}</h3><ul class="list">${g.gmVotes.length ? g.gmVotes.map((v) => `<li>${v.correct ? '✅' : '❌'} <b>${esc(v.voter)}</b><span class="grow"></span>→ ${esc(v.target)}${v.voter === g.gmAuthor ? ' <span class="muted small">(bluff)</span>' : ''}</li>`).join('') : '<li class="muted">No votes yet</li>'}</ul></div><div class="spacer"></div>`
          : '';
        const head = `<p class="muted center">Confession ${g.index} of ${g.count}</p><div class="quote">${esc(g.text)}</div><div class="spacer"></div>${gmCard}`;
        if (g.phase === 'voting') {
          return `${head}
            <h3>Who said that? <span class="muted small">${g.votesIn}/${g.voterCount} voted</span></h3>
            ${g.isMine ? '<p class="muted">🤫 This one’s yours. Vote for someone else to bluff!</p>' : ''}
            ${g.inGame ? `<div class="vote-grid">${g.candidates.map((c) => `<button class="${g.myVote === c.id ? 'selected primary' : ''}" data-click="action" data-type="vote" data-target="${c.id}">${esc(c.name)}</button>`).join('')}</div>` : ''}`;
        }
        const r = g.reveal;
        return `${head}
          <div class="banner win"><div>It was</div><div class="big" style="font-size:2.2rem">${esc(r.author)}</div><div class="small">fooled ${r.fooled} ${r.fooled === 1 ? 'person' : 'people'}</div></div>
          <div class="card"><ul class="list">${r.guesses.length ? r.guesses.map((x) => `<li>${x.correct ? '✅' : '❌'} <b>${esc(x.voter)}</b><span class="grow"></span>guessed ${esc(x.guess)}</li>`).join('') : '<li class="muted">No guesses</li>'}</ul></div>
          ${view.isHost ? `<div class="spacer"></div><button class="big primary" data-click="action" data-type="next">${g.index >= g.count ? '🏁 Results' : '➡️ Next confession'}</button>` : ''}`;
      }
      return `${g.note ? `<div class="card flat center">${esc(g.note)}</div>` : '<div class="banner win"><div class="big" style="font-size:2rem">🏁 All confessions revealed!</div></div>'}`;
    },

    headsUp(g) {
      const teams = `<div class="teams">${g.teams
        .map(
          (t, i) => `<div class="team t${i} ${t.playing && g.phase !== 'over' ? 'playing' : ''}">
          <div class="tname"><b>${esc(t.name)}</b>${g.myTeam === i ? ' <span class="badge">you</span>' : ''}</div>
          <div class="tscore">${t.score}</div>
          <div class="mem">${t.members.map((m) => esc(m.name)).join(', ')}</div></div>`
        )
        .join('')}</div><div class="spacer"></div>`;
      const playing = g.teams.find((t) => t.playing);

      if (g.phase === 'over') {
        const [a, b] = g.teams;
        const tie = a.score === b.score;
        const win = a.score > b.score ? a : b;
        return `<div class="banner win"><div class="big" style="font-size:2rem">${tie ? '🤝 It’s a tie!' : `🏆 ${esc(win.name)} wins!`}</div></div><div class="spacer"></div>${teams}${lastTurnCard(g)}`;
      }
      if (g.phase === 'ready') {
        return `${teams}
          <div class="banner ${g.isGiver ? 'turn' : ''}">
            <div>Round ${g.round} of ${g.rounds} · ${esc(playing.name)}</div>
            <div class="big" style="font-size:2rem">${g.isGiver ? '🎤 You’re giving clues!' : `🎤 ${esc(g.giverName)} gives clues`}</div>
          </div><div class="spacer"></div>
          ${g.isGiver || view.isHost ? `<button class="big primary" data-click="action" data-type="startTurn">▶ Start turn</button><div class="spacer"></div>` : ''}
          ${lastTurnCard(g)}`;
      }
      const got = g.turnLog.filter((l) => l.result === 'got').length;
      const tally = `<p class="center muted">✅ ${got} · ⏭ ${g.turnLog.filter((l) => l.result === 'skip').length} · ❌ ${g.turnLog.filter((l) => l.result === 'foul').length}</p>`;
      const card = g.card
        ? `<div class="taboo-card"><div class="word">${esc(g.card.word)}</div><span class="ban">DON’T SAY</span><ul>${g.card.taboo.map((t) => `<li>${esc(t)}</li>`).join('')}</ul></div><div class="spacer"></div>`
        : '';
      if (g.isGm) {
        return `<p class="center"><b>${esc(g.giverName)}</b> is describing for ${esc(playing.name)}</p>${card}
          <div class="row"><button class="good grow big" data-click="action" data-type="got">✅ Got it</button><button class="bad grow big" data-click="action" data-type="foul">❌ Foul</button></div>
          <div class="spacer"></div><button class="big" data-click="action" data-type="skip">⏭ Skip card</button>
          ${tally}${teams}`;
      }
      if (g.isGiver) {
        return `${card}
          <p class="center muted">Describe it! The game master judges correct guesses and fouls.</p>
          <button class="big" data-click="action" data-type="skip">⏭ Skip this card</button>
          ${tally}<button class="ghost big" data-click="action" data-type="endTurn" data-confirm="End your turn early?">End turn</button>`;
      }
      if (g.guessing) {
        return `<div class="banner turn"><div class="big" style="font-size:2.4rem">🗣 GUESS!</div><div>${esc(g.giverName)} is describing a word. Shout your guesses!</div></div>${tally}${teams}`;
      }
      return `${teams}<p class="center"><b>${esc(g.giverName)}</b> is describing for ${esc(playing.name)}. The game master is watching for banned words.</p>${tally}`;
    },

    hotSeat(g) {
      const progress = `<p class="center muted small">Seat ${Math.min(g.progress.done + 1, g.progress.total)} of ${g.progress.total}${g.nextName && g.phase !== 'over' ? ` · next: ${esc(g.nextName)}` : ''}</p>`;
      if (g.phase === 'over') {
        return `<div class="banner win"><div class="big" style="font-size:2rem">🔥 Everyone has been in the seat!</div></div>
          <div class="card"><h3>Challenges taken</h3><ul class="list">${g.taken.length ? g.taken.map((t) => `<li>${esc(t.name)}<span class="grow"></span>${t.n}</li>`).join('') : '<li class="muted">None. Brutally honest group!</li>'}</ul></div>`;
      }
      if (g.phase === 'ready') {
        const canStart = g.inSeat || view.isHost;
        return `<div class="banner ${g.inSeat ? 'turn' : ''}"><div>Up next in the hot seat</div><div class="big" style="font-size:2.2rem">🔥 ${g.inSeat ? 'YOU' : esc(g.seatedName)}</div></div>
          <div class="spacer"></div>${canStart ? '<button class="big primary" data-click="action" data-type="startSeat">▶ Start</button>' : ''}${progress}`;
      }
      if (g.phase === 'challenge') {
        return `<div class="challenge">🎲 ${esc(g.challenge)}</div><p class="center muted">${g.forced ? '⚠️ Forced by the game master. ' : ''}${g.inSeat ? 'Your challenge! Go!' : `${esc(g.seatedName)} is doing a challenge`}</p>
          ${g.inSeat || view.isHost ? '<button class="big good" data-click="action" data-type="challengeDone">✅ Challenge done</button>' : ''}${progress}`;
      }
      if (g.inSeat) {
        return `<div class="banner turn"><div class="big" style="font-size:2rem">🔥 You’re in the hot seat!</div><div>Answer every question honestly… or take a challenge.</div></div>
          <div class="spacer"></div><button class="big bad" data-click="action" data-type="challenge">🎲 Take a challenge instead</button>${progress}`;
      }
      if (g.isGm) {
        return `<div class="banner"><div>🧑‍⚖️ In the hot seat</div><div class="big" style="font-size:2.2rem">${esc(g.seatedName)}</div><div>Did they dodge a question?</div></div>
          <div class="spacer"></div><button class="big bad" data-click="action" data-type="forceChallenge" data-confirm="Force ${esc(g.seatedName)} to take a challenge?">⚠️ Force a challenge</button>${progress}`;
      }
      return `<div class="banner"><div>Fire away! Ask</div><div class="big" style="font-size:2.2rem">${esc(g.seatedName)}</div><div>anything</div></div>
        <div class="spacer"></div>
        ${g.suggestion ? `<div class="card"><div class="muted small">Question idea</div><p style="font-size:1.15rem;margin:6px 0 10px">${esc(g.suggestion)}</p><button class="chip" data-click="action" data-type="newQuestion">🔄 Another one</button></div>` : ''}${progress}`;
    },
  };

  // ---------- offline (in person) screens: the GM drives, phones watch ----------

  const offBtn = (type, label, cls, extra) =>
    `<button class="big ${cls || ''}" data-click="offline" data-type="${type}" ${extra || ''}>${label}</button>`;

  function teamScores(g) {
    return `<div class="teams">${g.teams
      .map(
        (t, i) => `<div class="team t${i} ${t.playing ? 'playing' : ''}">
        <div class="tname"><b>${esc(t.name)}</b>${g.myTeam === i ? ' <span class="badge">you</span>' : ''}</div>
        <div class="tscore">${t.score}</div>
        <div class="mem">${t.members.map((m) => esc(m.name)).join(', ')}</div></div>`
      )
      .join('')}</div><div class="spacer"></div>`;
  }

  function tabooCard(card) {
    return `<div class="taboo-card"><div class="word">${esc(card.word)}</div><span class="ban">DON’T SAY</span><ul>${card.taboo
      .map((t) => `<li>${esc(t)}</li>`)
      .join('')}</ul></div><div class="spacer"></div>`;
  }

  function roundResult(g) {
    const l = g.last;
    if (!l) return '';
    return `<div class="banner ${l.got ? 'win' : 'lose'}">
        <div>${esc(l.team)} · ${esc(l.giver)} gave the clues</div>
        <div class="big" style="font-size:2rem">${l.got ? `✅ Got it! +${l.points}` : '❌ Missed'}</div>
        <div>The word was <b>${esc(l.word)}</b></div>
        <div class="small">Banned: ${l.taboo.map(esc).join(', ')}</div>
      </div><div class="spacer"></div>`;
  }

  const offlineRenderers = {
    headsUp(g) {
      if (g.phase === 'over') {
        const [a, b] = g.teams;
        const tie = a.score === b.score;
        const win = a.score > b.score ? a : b;
        return `<div class="banner win"><div>🏁 Final result</div><div class="big" style="font-size:2rem">${tie ? '🤝 It’s a tie!' : `🏆 ${esc(win.name)} wins!`}</div></div>
          <div class="spacer"></div>${teamScores(g)}${roundResult(g)}`;
      }
      if (g.phase === 'ready') {
        return `${roundResult(g)}${teamScores(g)}
          <div class="banner ${g.isGiver ? 'turn' : ''}">
            <div>Round ${g.round} of ${g.rounds}</div>
            <div class="big" style="font-size:2.2rem">${esc(g.teamName)} is up</div>
            <div>🎤 ${g.isGiver ? 'You give the clues!' : `${esc(g.giverName)} gives the clues`}</div>
          </div><div class="spacer"></div>
          ${g.isGm ? offBtn('startTurn', `▶ Start: show the word for ${esc(g.teamName)}`, 'primary') : '<p class="center muted">Waiting for the game master to start…</p>'}`;
      }
      if (g.phase === 'turn') {
        if (g.isGm) {
          return `<p class="center">Show this to <b>${esc(g.giverName)}</b> (${esc(g.teamName)})</p>${tabooCard(g.card)}
            ${offBtn('endTurn', '⏹ End turn early', 'ghost', 'data-confirm="End the turn now?"')}`;
        }
        return `<div class="banner turn"><div class="big" style="font-size:2.2rem">🗣 ${esc(g.teamName)}</div>
            <div>${g.isGiver ? 'Describe the word! Don’t say it or the banned words.' : g.myTeam >= 0 && g.teams[g.myTeam].playing ? 'Guess out loud!' : `${esc(g.giverName)} is describing. Listen for banned words!`}</div></div>
          <div class="spacer"></div>${teamScores(g)}`;
      }
      if (g.phase === 'judging') {
        if (g.isGm) {
          return `${tabooCard(g.card)}<h2 class="center">Did ${esc(g.teamName)} get it?</h2>
            <div class="row"><button class="good grow big" data-click="offline" data-type="judge" data-got="true">✅ Got it (+${g.pointsPerRound})</button>
            <button class="bad grow big" data-click="offline" data-type="judge" data-got="false">❌ Missed</button></div>`;
        }
        return `<div class="banner"><div class="big" style="font-size:1.8rem">⏳ Time’s up!</div><div>The game master is scoring ${esc(g.teamName)}’s round…</div></div>
          <div class="spacer"></div>${teamScores(g)}`;
      }
      // result
      return `${roundResult(g)}${teamScores(g)}
        ${g.isGm ? offBtn('next', g.finalTurn ? '🏁 Final results' : '➡ Next team', 'primary') : '<p class="center muted">Next team coming up…</p>'}`;
    },

    spy(g) {
      const role = g.isGm
        ? `<div class="banner" data-click="toggleRole" style="cursor:pointer">
            <div class="small">🧑‍⚖️ Umpire’s eyes only · ${ui.hideRole ? 'tap to show' : 'tap to hide'}</div>
            <div class="${ui.hideRole ? 'reveal-blur' : ''}"><div>Word: <b style="font-size:1.6rem">${esc(g.word)}</b> <span class="small">(${esc(g.category)})</span></div>
            <div>Spy: <b style="font-size:1.4rem">🕵️ ${esc(g.spyName)}</b></div></div></div><div class="spacer"></div>`
        : g.inGame
        ? `<div class="banner ${g.isSpy ? 'spy' : ''}" data-click="toggleRole" style="cursor:pointer">
            <div class="small">${ui.hideRole ? 'Tap to show your role' : 'Tap to hide'}</div>
            <div class="${ui.hideRole ? 'reveal-blur' : ''}">${
              g.isSpy
                ? `<div class="big" style="font-size:2rem">🕵️ You are the SPY</div><div>Category: <b>${esc(g.category)}</b>. Blend in!</div>`
                : `<div>The secret word is</div><div class="big" style="font-size:2.2rem">${esc(g.word)}</div><div class="small">Category: ${esc(g.category)}</div>`
            }</div></div><div class="spacer"></div>`
        : `<div class="card flat center">Category: <b>${esc(g.category)}</b></div><div class="spacer"></div>`;
      const outNote = g.isOut ? '<div class="card flat center">You were voted out. You weren’t the spy! Keep watching.</div><div class="spacer"></div>' : '';
      const outList = g.out.length ? `<p class="center muted small">Out: ${g.out.map(esc).join(', ')}</p>` : '';
      const chips = `<div class="card flat"><div class="pchips">${g.order
        .map((p) => `<span class="pchip ${p.id === g.currentId ? 'now' : ''}">${esc(p.name)}</span>`)
        .join('')}</div></div>`;

      if (g.phase === 'clues') {
        return `${role}${outNote}
          <p class="center muted">${g.cycle > 1 ? `Round of clues #${g.cycle} · ` : ''}Lap ${g.round} of ${g.rounds}</p>
          <div class="banner ${g.myTurn ? 'turn' : ''}">${
            g.myTurn
              ? '<div class="big" style="font-size:1.6rem">🗣 Your turn!</div><div>Say a word close to the secret word, out loud.</div>'
              : `<div>Clue from</div><div class="big" style="font-size:2rem">${esc(nameOf(g.currentId))}</div>`
          }</div><div class="spacer"></div>
          ${g.isGm ? `${offBtn('next', '✓ Next player', 'primary')}<div class="spacer"></div>${offBtn('voteNow', '🗳 Vote now', 'bad', 'data-confirm="Stop the clues and vote now?"')}<div class="spacer"></div>` : ''}
          ${chips}${outList}`;
      }
      if (g.phase === 'voting') {
        return `${role}${outNote}
          <div class="banner"><div class="big" style="font-size:1.8rem">🗳 Vote by hand!</div><div>Who is the spy? Point on three…</div></div><div class="spacer"></div>
          ${
            g.isGm
              ? `<h3>Who did the room vote out?</h3><div class="vote-grid">${g.order
                  .map((p) => `<button data-click="offline" data-type="voteOut" data-target="${p.id}" data-confirm="Vote out ${esc(p.name)}?">${esc(p.name)}${p.id === g.spyId ? ' 🕵️' : ''}</button>`)
                  .join('')}</div>`
              : '<p class="center muted">The game master records the vote.</p>'
          }${outList}`;
      }
      if (g.phase === 'notSpy') {
        return `${role}${outNote}
          <div class="banner lose"><div class="big" style="font-size:1.8rem">${esc(g.lastOut)} was NOT the spy!</div><div>They’re out. The rest go again.</div></div>
          <div class="spacer"></div>${g.isGm ? offBtn('continue', '▶ Next round of clues', 'primary') : ''}${outList}`;
      }
      const o = g.outcome;
      const iWon = (o.winner === 'spy' && g.isSpy) || (o.winner === 'group' && g.inGame && !g.isSpy);
      return `<div class="banner ${o.winner === 'none' || g.isGm ? '' : iWon ? 'win' : 'lose'}">
          <div class="big" style="font-size:1.8rem">${o.winner === 'spy' ? '🕵️ The spy wins!' : o.winner === 'group' ? '🎉 The group wins!' : 'Game over'}</div>
          <div>${esc(o.reason)}</div></div>
        <div class="card"><ul class="list">
          <li>The spy was <span class="grow"></span><b>${esc(o.spyName)}</b></li>
          <li>The word was <span class="grow"></span><b>${esc(g.word)}</b> <span class="muted small">(${esc(g.category)})</span></li>
          ${g.out.length ? `<li>Voted out first <span class="grow"></span>${g.out.map(esc).join(', ')}</li>` : ''}
        </ul></div>`;
    },

    whoSaidThat(g) {
      if (g.phase === 'writing' || g.phase === 'over') return renderers.whoSaidThat(g);
      const head = `<p class="muted center">Confession ${g.index} of ${g.count}</p><div class="quote">${esc(g.text)}</div><div class="spacer"></div>`;
      if (g.phase === 'showing') {
        return `${head}
          ${g.isGm ? `<div class="card"><h3>🧑‍⚖️ Written by ${esc(g.author)}</h3><p class="muted small">Let the room argue it out, then reveal.</p></div><div class="spacer"></div>${offBtn('reveal', '🔓 Reveal the author', 'primary')}` : `<div class="banner"><div class="big" style="font-size:1.8rem">🤔 Who said that?</div><div>${g.isMine ? '🤫 It’s yours. Keep a straight face!' : 'Argue it out loud!'}</div></div>`}`;
      }
      return `${head}
        <div class="banner win"><div>It was</div><div class="big" style="font-size:2.4rem">${esc(g.author)}</div></div>
        ${g.isGm ? `<div class="spacer"></div>${offBtn('next', g.index >= g.count ? '🏁 Finish' : '➡ Next confession', 'primary')}` : ''}`;
    },

    lastLetter(g) {
      if (g.phase === 'over') return renderers.lastLetter(g);
      const letter = g.letter ? g.letter.toUpperCase() : null;
      const chips = g.order
        .map((p) => `<span class="pchip ${p.id === g.currentId ? 'now' : ''} ${p.alive ? '' : 'out'}">${esc(p.name)}</span>`)
        .join('');
      const last = g.words[g.words.length - 1];
      return `
        <div class="banner ${g.myTurn ? 'turn' : ''}">
          <div>${g.myTurn ? '🎯 Your turn! Say a word out loud starting with' : `${esc(nameOf(g.currentId))} needs a word starting with`}</div>
          <div class="big">${letter ? esc(letter) : 'Any letter!'}</div>
        </div><div class="spacer"></div>
        ${
          g.isGm
            ? `${wordForm('word', `Type what ${nameOf(g.currentId)} said`, '✓ Accept', { focus: true })}
               ${offBtn('out', `❌ ${esc(nameOf(g.currentId))} is out`, 'bad', `data-confirm="Knock ${esc(nameOf(g.currentId))} out?"`)}<div class="spacer"></div>
               ${last ? `<button class="ghost big" data-click="offline" data-type="rejectLast" data-confirm="Reject “${esc(last.word)}”? ${esc(last.name)} will be knocked out.">↩ Reject “${esc(last.word)}” (${esc(last.name)} is out)</button><div class="spacer"></div>` : ''}`
            : ''
        }
        <div class="card flat"><div class="pchips">${chips}</div></div>
        ${chainCard(g)}`;
    },

    oneWordStory(g) {
      if (g.phase === 'writing') {
        const words = g.words.map((w, i) => (i === g.words.length - 1 ? `<span class="last">${esc(w.word)}</span>` : esc(w.word))).join(' ');
        return `
          <div class="card"><div class="story">${words || '<span class="muted">The story starts here…</span>'}</div>
            <p class="muted small" style="margin-top:10px">${g.words.length} / ${g.maxWords} words</p></div><div class="spacer"></div>
          <div class="banner ${g.myTurn ? 'turn' : ''}">${g.myTurn ? '<b>✍️ Your turn: say ONE word out loud!</b>' : `<div>Next word from</div><div class="big" style="font-size:2rem">${esc(nameOf(g.currentId))}</div>`}</div>
          <div class="spacer"></div>
          ${g.isGm ? `${wordForm('story', `Type ${nameOf(g.currentId)}’s word`, '✓ Add', { focus: true })}${offBtn('theEnd', '📕 The End')}` : ''}`;
      }
      if (g.phase === 'ended') {
        if (!g.isGm) {
          const last = g.stories[g.stories.length - 1];
          return `<div class="card"><h3>📖 Story #${g.stories.length}</h3><div class="story">${last ? esc(last.text) : ''}</div></div>
            <p class="center muted">${g.stories.length > 1 ? 'Which story was funniest? Decide out loud!' : 'The game master picks what’s next…'}</p>`;
        }
        return `<h2>📖 Stories</h2>${g.stories
          .map(
            (st, i) => `<div class="card"><b>#${i + 1}</b> <span class="story" style="font-size:1rem">${esc(st.text)}</span>
              <div class="spacer"></div><button class="chip" data-click="offline" data-type="pickWinner" data-story="${i}">👑 Funniest</button></div>`
          )
          .join('')}<div class="spacer"></div>${offBtn('newStory', '✍️ New story', 'primary')}`;
      }
      return renderers.oneWordStory(g);
    },

    hotSeat(g) {
      if (g.phase === 'over') return renderers.hotSeat(g);
      if (g.phase === 'ready') {
        return `<div class="banner ${g.inSeat ? 'turn' : ''}"><div>Up next in the hot seat</div><div class="big" style="font-size:2.2rem">🔥 ${g.inSeat ? 'YOU' : esc(g.seatedName)}</div></div>
          <div class="spacer"></div>${g.isGm ? offBtn('startSeat', '▶ Start the seat', 'primary') : '<p class="center muted">Waiting for the game master to start…</p>'}`;
      }
      const progress = `<p class="center muted small">Seat ${Math.min(g.progress.done + 1, g.progress.total)} of ${g.progress.total}${g.nextName ? ` · next: ${esc(g.nextName)}` : ''}</p>`;
      if (g.phase === 'challenge') {
        return `<div class="challenge">🎲 ${esc(g.challenge)}</div><p class="center muted">${g.forced ? '⚠️ Forced by the game master. ' : ''}${g.inSeat ? 'Your challenge! Go!' : `${esc(g.seatedName)} is doing a challenge`}</p>
          ${g.isGm ? offBtn('challengeDone', '✅ Challenge done', 'good') : ''}${progress}`;
      }
      if (g.isGm) {
        return `<div class="banner"><div>🧑‍⚖️ In the hot seat</div><div class="big" style="font-size:2.2rem">${esc(g.seatedName)}</div></div><div class="spacer"></div>
          ${offBtn('challenge', '🎲 They take a challenge', 'primary')}<div class="spacer"></div>
          ${offBtn('forceChallenge', '⚠️ Force a challenge (they dodged)', 'bad', `data-confirm="Force ${esc(g.seatedName)} to take a challenge?"`)}${progress}`;
      }
      if (g.inSeat) {
        return `<div class="banner turn"><div class="big" style="font-size:2rem">🔥 You’re in the hot seat!</div><div>Answer honestly out loud, or tell the game master you’ll take a challenge.</div></div>${progress}`;
      }
      return renderers.hotSeat(g);
    },
  };

  function chainCard(g) {
    if (!g.words.length) return '';
    return `<div class="card"><h3>Word chain <span class="muted small">(${g.wordCount})</span></h3><div class="chain">${g.words
      .slice()
      .reverse()
      .map((w) => `<span class="w" title="${esc(w.name)}"><b>${esc(w.word[0].toUpperCase())}</b>${esc(w.word.slice(1))}</span>`)
      .join('')}</div></div>`;
  }

  function lastTurnCard(g) {
    const lt = g.lastTurn;
    if (!lt) return '';
    const icon = { got: '✅', skip: '⏭', foul: '❌' };
    return `<div class="card"><h3>Last turn: ${esc(lt.giver)} (${esc(lt.team)}) ${lt.points >= 0 ? '+' : ''}${lt.points}</h3>
      <div class="chain">${lt.log.map((l) => `<span class="w">${icon[l.result]} ${esc(l.word)}</span>`).join('') || '<span class="muted">No words</span>'}</div></div>`;
  }

  // ---------- events ----------

  document.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-click]');
    if (!el || el.disabled) return;
    if (el.dataset.confirm && !confirm(el.dataset.confirm)) return;
    const d = el.dataset;
    switch (d.click) {
      case 'create':
      case 'join':
        return enter(d.click);
      case 'share':
        return share();
      case 'local':
        return startLocal();
      case 'install':
        return install();
      case 'handoff':
        return handoff(d.step, d.id);
      case 'pick':
        return act('selectGame', { gameId: d.game });
      case 'setting': {
        const value = d.value === 'off' ? null : d.value === 'true' ? true : d.value === 'false' ? false : Number(d.value);
        const gameId = view.game ? view.game.id : view.selectedGame;
        return act('setSetting', { gameId, key: d.key, value });
      }
      case 'award':
        return act('award', { playerId: d.id, points: Number(d.points) });
      case 'suggest':
        return act('applySuggestion', { id: d.id });
      case 'mode':
        return act('setMode', { mode: d.mode });
      case 'offline': {
        const payload = { type: d.type };
        if (d.target) payload.target = d.target;
        if (d.story !== undefined) payload.story = Number(d.story);
        if (d.got !== undefined) payload.got = d.got === 'true';
        const res = await act('action', payload);
        if (res.ok && res.rejected) toast(res.rejected, true);
        return;
      }
      case 'judge':
        return act('action', { type: 'judgeGuess', correct: d.correct === 'true' });
      case 'resetSettings':
        return act('resetSettings', { gameId: view.selectedGame });
      case 'start':
        return act('start');
      case 'control':
        if (d.op === 'lobby' || d.op === 'again') ui.showSettings = false;
        return act('control', { op: d.op });
      case 'toggleSettings':
        ui.showSettings = !ui.showSettings;
        return render();
      case 'toggleRole':
        ui.hideRole = !ui.hideRole;
        return render();
      case 'menu':
        ui.menuFor = d.id || null;
        return render();
      case 'kick':
        if (!confirm(`Remove ${nameOf(d.id)} from the room?`)) return;
        ui.menuFor = null;
        return act('kick', { playerId: d.id });
      case 'makeHost':
        if (!confirm(`Make ${nameOf(d.id)} the game master?`)) return;
        ui.menuFor = null;
        return act('makeHost', { playerId: d.id });
      case 'leave':
        if (!confirm('Leave this room?')) return;
        await act('leave');
        saveRoom(null);
        view = null;
        return render();
      case 'action': {
        const payload = { type: d.type };
        if (d.target) payload.target = d.target;
        if (d.story !== undefined) payload.story = Number(d.story);
        const res = await act('action', payload);
        if (res.ok && res.rejected) toast(res.rejected, true);
        return;
      }
      default:
    }
  });

  // Text forms → game actions. Each form name maps to an action + field.
  const FORMS = {
    word: { type: 'word', field: 'word' },
    story: { type: 'word', field: 'word' },
    clue: { type: 'clue', field: 'text', allowEmpty: true },
    guess: { type: 'guess', field: 'word' },
    confess: { type: 'submit', field: 'text' },
  };

  document.addEventListener('submit', async (e) => {
    const form = e.target.closest('[data-form]');
    if (!form) return;
    e.preventDefault();
    const name = form.dataset.form;
    if (name === 'join') return enter('join');
    if (name === 'addPlayer') {
      const input = form.querySelector('[data-keep]');
      const res = await act('addPlayer', { name: input.value.trim() }, { form: name });
      if (res.ok) {
        setFormError(name, '');
        const el = document.querySelector('[data-keep="addPlayer"]');
        if (el) {
          el.value = '';
          el.focus();
        }
      }
      return;
    }
    const spec = FORMS[name];
    if (!spec) return;
    const input = form.querySelector('[data-keep]');
    const value = input.value.trim();
    if (!value && !spec.allowEmpty) return setFormError(name, 'Type something first');
    const res = await act('action', { type: spec.type, [spec.field]: value }, { form: name });
    if (!res.ok) return;
    // The screen may have re-rendered while we waited: use the input that's on screen now.
    const current = document.querySelector(`[data-form="${name}"] [data-keep]`) || input;
    if (res.rejected) {
      setFormError(name, res.rejected);
      current.select();
      return;
    }
    setFormError(name, '');
    if (name !== 'confess') {
      current.value = '';
    } else {
      toast('Submitted secretly 🤫');
    }
  });

  async function enter(kind) {
    const nameEl = document.getElementById('name');
    const codeEl = document.getElementById('code');
    const name = (nameEl.value || '').trim();
    if (!name) {
      ui.homeError = 'Enter your name first';
      nameEl.focus();
      return render();
    }
    localStorage.setItem(LS_NAME, name);
    const code = (codeEl.value || '').trim().toUpperCase();
    if (kind === 'join' && code.length !== 4) {
      ui.homeError = 'Enter the 4-letter room code';
      codeEl.focus();
      return render();
    }
    const res = await emit(kind, { name, code, playerId });
    if (!res.ok) {
      ui.homeError = res.error;
      return render();
    }
    ui.homeError = '';
    if (res.playerId && res.playerId !== playerId) {
      // Reclaimed an offline seat with the same name.
      playerId = res.playerId;
      localStorage.setItem(LS_ID, playerId);
    }
    if (location.search) history.replaceState(null, '', location.pathname);
    saveRoom(res.code);
  }

  async function share() {
    const url = `${location.origin}/?room=${view.code}`;
    const text = `Join my Word Game House room: ${view.code}`;
    try {
      if (navigator.share) return await navigator.share({ title: 'Word Game House', text, url });
      await navigator.clipboard.writeText(url);
      toast('Room link copied!');
    } catch (_) {
      toast(`Room code: ${view.code}`);
    }
  }

  render();
  boot();
})();
