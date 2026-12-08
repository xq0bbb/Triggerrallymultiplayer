/*
 * Trigger Rally multiplayer client.
 *
 * Model: every player simulates their own car locally (so driving feels exactly
 * like single player) and streams its state to the server at 20 Hz. The server
 * relays states to the other players in the room, and each client renders the
 * others as kinematic "puppet" vehicles with snapshot interpolation.
 *
 * The lobby is a DOM overlay owned by this module (not a Backbone view) so it
 * survives route changes between the menu and the race.
 */
define([
  'jquery',
  'underscore',
  'backbone-full',
  'THREE',
  'models/index',
  'game/game'
], function($, _, Backbone, THREE, models, gameGame) {
  const Vec3 = THREE.Vector3;
  const Quat = THREE.Quaternion;

  const SEND_MS = 50;           // state upload interval (20 Hz)
  const INTERP_MS = 130;        // remote cars are rendered this far in the past
  const MAX_EXTRAP_MS = 300;    // how long we extrapolate when snapshots dry up
  const TELEPORT_DIST = 15;     // jumps bigger than this are not interpolated (respawns)
  const HUD_MS = 200;

  const TRACK_NAMES = {
    RF87t6b6: 'Cliffhanger',
    uUJTPz6M: 'Forest meander',
    v3base2: 'Base'
  };

  const store = {
    get(k, d) { try { return localStorage.getItem(k) || d; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }
  };

  const esc = s => String(s).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const pad2 = n => (n < 10 ? '0' : '') + n;
  const formatTime = t => {
    const m = Math.floor(t / 60);
    t -= m * 60;
    const s = Math.floor(t);
    const c = Math.floor((t - s) * 100);
    return m + ':' + pad2(s) + '.' + pad2(c);
  };
  const ordinal = n => {
    const s = ['th', 'st', 'nd', 'rd'], v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  };
  const r = (x, p) => { const m = Math.pow(10, p); return Math.round(x * m) / m; };

  // ------------------------------------------------------------------ Remote

  // A remote player's car. Data (snapshots) lives here permanently; the game
  // objects only exist while a drive view is attached.
  class Remote {
    constructor(info) {
      this.id = info.id;
      this.name = info.name;
      this.color = info.color;
      this.car = info.car;
      this.snaps = [];
      this.off = null;           // min-filtered (arrival - senderTs), ms
      this.game = null;
      this.vehicle = null;
      this.destroyed = false;
      this.nextCp = 0;
      this.pos = new Vec3();     // latest rendered position, for tags / standings
      this.hasPos = false;
      this.lastSample = 0;
      this.wingFold = 1;
      this.tag = null;
    }

    push(s) {
      const arrival = performance.now();
      const d = arrival - s.ts;
      if (this.off === null) this.off = d;
      else if (d < this.off) this.off = d;
      else this.off += (d - this.off) * 0.01;   // slowly forget old minima (clock drift)
      this.nextCp = s.n || 0;
      const last = this.snaps[this.snaps.length - 1];
      if (last && s.ts <= last.ts) return;       // out of order / duplicate
      this.snaps.push(s);
      if (this.snaps.length > 60) this.snaps.shift();
    }

    attach(drive) {
      if (this.game || this.destroyed) return;
      const car = models.Car.findOrCreate(this.car || 'ArbusuG');
      car.fetch({
        success: () => {
          if (this.destroyed || this.game || MP.drive !== drive) return;
          const cfg = Object.assign({}, car.config, { isRemote: true });
          const game = new gameGame.Game(drive.client.track);
          this.game = game;
          game.addCarConfig(cfg, progress => {
            this.vehicle = progress.vehicle;
            this._makePuppet(progress.vehicle);
          });
          drive.client.addGame(game, { isRemote: true });
          this._makeTag();
        }
      });
    }

    detach() {
      if (this.game) {
        try { this.game.destroy(); } catch (e) { console.error(e); }
      }
      this.game = null;
      this.vehicle = null;
      if (this.tag) { this.tag.remove(); this.tag = null; }
    }

    destroy() {
      this.destroyed = true;
      this.detach();
    }

    _makeTag() {
      this.tag = $('<div class="mp-tag"></div>')
        .append($('<span class="mp-dot"></span>').css('background', this.color))
        .append($('<span class="mp-tagname"></span>').text(this.name))
        .appendTo('#mp-tags');
    }

    // Turn a normal vehicle into a kinematic puppet driven by network state.
    _makePuppet(vehicle) {
      const self = this;
      const body = vehicle.body;
      body.tick = function() {};
      vehicle.tick = function() {};
      // Sim.tick() calls getState() once per frame for the interpolated render pose,
      // so evaluating the network buffer here gives smooth motion at any frame rate.
      body.getState = function() { return self.sample(vehicle); };
    }

    sample(vehicle) {
      const nowMs = performance.now();
      const dt = Math.min(0.1, Math.max(0, (nowMs - this.lastSample) / 1000));
      this.lastSample = nowMs;

      const state = {
        pos: new Vec3(), ori: new Quat(0, 0, 0, 1), linVel: new Vec3(), angVel: new Vec3()
      };
      const snaps = this.snaps;
      if (snaps.length === 0 || this.off === null) {
        if (this.hasPos) state.pos.copy(this.pos);
        else state.pos.set(0, 0, -1000);   // hidden below the world until we hear from them
        return state;
      }

      const t = nowMs - this.off - INTERP_MS;   // render time in the sender's clock
      let a = null, b = null;
      for (let i = snaps.length - 1; i >= 0; --i) {
        if (snaps[i].ts <= t) { a = snaps[i]; b = snaps[i + 1] || null; break; }
      }

      let pos, ori, vel, wheels, steer, wings;
      if (!a) {
        a = snaps[0];                        // before the first snapshot: hold it
        pos = a.p; ori = a.q; vel = a.v; wheels = a.w; steer = a.st; wings = a.x;
      } else if (b && Math.hypot(b.p[0] - a.p[0], b.p[1] - a.p[1], b.p[2] - a.p[2]) < TELEPORT_DIST) {
        const f = Math.min(1, Math.max(0, (t - a.ts) / (b.ts - a.ts)));
        pos = [0, 1, 2].map(i => a.p[i] + (b.p[i] - a.p[i]) * f);
        vel = [0, 1, 2].map(i => a.v[i] + (b.v[i] - a.v[i]) * f);
        const qa = new Quat(a.q[0], a.q[1], a.q[2], a.q[3]);
        const qb = new Quat(b.q[0], b.q[1], b.q[2], b.q[3]);
        const q = qa.slerp(qb, f);
        ori = [q.x, q.y, q.z, q.w];
        wheels = a.w && b.w ? a.w.map((w, i) => [
          w[0] + (b.w[i][0] - w[0]) * f, w[1] + (b.w[i][1] - w[1]) * f]) : a.w;
        steer = a.st + (b.st - a.st) * f;
        wings = a.x && b.x ? a.x.map((x, i) => x + (b.x[i] - x) * f) : a.x;
      } else {
        // Past the newest snapshot (or a teleport): extrapolate from the latest one.
        const last = b || a;
        const ex = Math.min(MAX_EXTRAP_MS, Math.max(0, t - last.ts)) / 1000;
        pos = [last.p[0] + last.v[0] * ex, last.p[1] + last.v[1] * ex, last.p[2] + last.v[2] * ex];
        ori = last.q; vel = last.v; wheels = last.w; steer = last.st; wings = last.x;
      }

      // Drop snapshots we will never need again.
      while (snaps.length > 2 && snaps[1].ts < t - 500) snaps.shift();

      state.pos.set(pos[0], pos[1], pos[2]);
      state.ori.set(ori[0], ori[1], ori[2], ori[3]).normalize();
      state.linVel.set(vel[0], vel[1], vel[2]);
      this.pos.copy(state.pos);
      this.hasPos = true;

      if (vehicle) {
        vehicle.wheelTurnPos = steer || 0;
        if (wheels) {
          for (let i = 0; i < vehicle.wheels.length && i < wheels.length; ++i) {
            const w = vehicle.wheels[i];
            w.ridePos = wheels[i][0];
            w.spinVel = wheels[i][1];
            w.spinPos = (w.spinPos + w.spinVel * dt) % (Math.PI * 2);
          }
        }
        if (wings && vehicle.cfg.wings) {
          vehicle.wingFold = wings[0];
          vehicle.liftForce = wings[1];
          vehicle.wingAileron = wings[2];
        }
      }
      return state;
    }
  }

  // ---------------------------------------------------------------- Multiplayer

  class Multiplayer {
    constructor() {
      this.app = null;
      this.ws = null;
      this.connected = false;
      this.connecting = false;
      this.myId = null;
      this.room = null;
      this.clockOffset = 0;
      this.bestRtt = Infinity;
      this.race = null;          // { track, raceId, goAt, finished }
      this.drive = null;         // attached drive view state
      this.remotes = new Map();
      this.message = '';
      this.panelOpen = false;
      this.results = null;
    }

    // ------------------------------------------------------------------ setup

    init(app) {
      this.app = app;
      this._buildDom();
      this._render();
      app.root.on('change:prefs.car', () => this._sendCar());
    }

    _buildDom() {
      const $root = $(
        '<div id="mp-root">' +
          '<button id="mp-toggle" type="button">Multiplayer</button>' +
          '<div id="mp-panel" class="mp-hidden"></div>' +
          '<div id="mp-hud" class="mp-hidden">' +
            '<div class="mp-hud-head"></div><div class="mp-hud-list"></div>' +
            '<div class="mp-hud-foot"><a href="#" data-act="leave">Leave race</a></div>' +
          '</div>' +
          '<div id="mp-tags"></div>' +
          '<div id="mp-results" class="mp-hidden"></div>' +
          '<div id="mp-toast"></div>' +
        '</div>').appendTo(document.body);
      this.$panel = $root.find('#mp-panel');
      this.$hud = $root.find('#mp-hud');
      this.$hudHead = this.$hud.find('.mp-hud-head');
      this.$hudList = this.$hud.find('.mp-hud-list');
      this.$results = $root.find('#mp-results');
      this.$toast = $root.find('#mp-toast');
      this.$toggle = $root.find('#mp-toggle');

      this.$toggle.on('click', () => {
        this.panelOpen = !this.panelOpen;
        this._render();
      });

      // Keep keypresses in the lobby inputs away from the game's key handlers.
      $root.on('keydown keyup keypress', 'input, select', e => e.stopPropagation());

      this.$panel.on('click', '[data-act]', e => {
        const act = $(e.currentTarget).data('act');
        this._onAction(act);
      });
      this.$panel.on('change', '#mp-track', e => this._send({ t: 'track', track: e.target.value }));
      this.$results.on('click', '[data-act]', e => this._onAction($(e.currentTarget).data('act')));
      this.$hud.on('click', '[data-act]', e => this._onAction($(e.currentTarget).data('act')));
    }

    _onAction(act) {
      switch (act) {
        case 'close':
          this.panelOpen = false;
          return this._render();
        case 'join': {
          const name = (this.$panel.find('#mp-name').val() || '').trim();
          const room = (this.$panel.find('#mp-room').val() || '').trim();
          const server = (this.$panel.find('#mp-server').val() || '').trim();
          store.set('mp.name', name);
          store.set('mp.server', server);
          return this.connect(name, room, server);
        }
        case 'leave':
          return this.leave();
        case 'ready': {
          const me = this._me();
          this._sendCar();
          return this._send({ t: 'ready', ready: !(me && me.ready) });
        }
        case 'start':
          this._sendCar();
          return this._send({ t: 'start' });
        case 'lobby':
          return this._send({ t: 'lobby' });
        case 'copy': {
          const code = this.room && this.room.code;
          if (code && navigator.clipboard) navigator.clipboard.writeText(code);
          return this._toast('Room code copied: ' + code);
        }
      }
    }

    // ------------------------------------------------------------- networking

    _defaultServer() {
      return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/mp';
    }

    connect(name, room, server) {
      if (this.ws) return;
      let url = server || this._defaultServer();
      if (!/^wss?:\/\//i.test(url)) {
        url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + url;
        if (!/\/mp$/.test(url)) url = url.replace(/\/+$/, '') + '/mp';
      }
      this.message = '';
      this.connecting = true;
      this._render();

      let ws;
      try {
        ws = new WebSocket(url);
      } catch (e) {
        this.connecting = false;
        this.message = 'Invalid server address.';
        return this._render();
      }
      this.ws = ws;
      let opened = false;

      ws.onopen = () => {
        opened = true;
        this.connected = true;
        this.connecting = false;
        this.bestRtt = Infinity;
        this._send({ t: 'join', room, name: name || 'Driver', car: this._carId() });
        // Estimate the server clock offset so everyone can start on the same instant.
        for (let i = 0; i < 6; ++i) {
          setTimeout(() => this._send({ t: 'ping', c: Date.now() }), i * 150);
        }
      };
      ws.onmessage = ev => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        this._onMessage(msg);
      };
      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        const wasConnected = this.connected;
        this.connected = false;
        this.connecting = false;
        this.myId = null;
        this.room = null;
        if (!opened) {
          this.message = "Couldn't reach the multiplayer server. If the game is hosted elsewhere, " +
            'enter your server address under Advanced.';
        } else if (wasConnected) {
          this.message = 'Disconnected from the server.';
          this._toast('Disconnected from the multiplayer server');
        }
        this._resetSession();
        this._render();
      };
      ws.onerror = () => {};
    }

    leave() {
      const ws = this.ws;
      this.message = '';
      if (ws) { this.ws = null; try { ws.close(); } catch (e) { /* ignore */ } }
      this.connected = false;
      this.connecting = false;
      this.myId = null;
      this.room = null;
      const wasRacing = !!this.drive || !!this.race;
      this._resetSession();
      this._render();
      if (wasRacing) this._goHome();
    }

    _resetSession() {
      this.detachDrive();
      this.race = null;
      this.results = null;
      this.remotes.forEach(rem => rem.destroy());
      this.remotes.clear();
      this.$results.addClass('mp-hidden');
      this.$hud.addClass('mp-hidden');
    }

    _send(msg) {
      if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(msg));
    }

    _serverNow() { return Date.now() + this.clockOffset; }

    _carId() {
      return (this.app && this.app.root.getCarId()) || 'ArbusuG';
    }

    _sendCar() {
      if (this.connected) this._send({ t: 'car', car: this._carId() });
    }

    _me() {
      return this.room && this.room.players.find(p => p.id === this.myId);
    }

    _isHost() {
      return !!(this.room && this.room.host === this.myId);
    }

    _onMessage(msg) {
      switch (msg.t) {
        case 'welcome':
          this.myId = msg.id;
          break;

        case 'pong': {
          const rtt = Date.now() - msg.c;
          if (rtt < this.bestRtt) {
            this.bestRtt = rtt;
            this.clockOffset = msg.s + rtt / 2 - Date.now();
          }
          break;
        }

        case 'error':
          this.message = msg.msg || 'Server error.';
          this._toast(this.message);
          if (this.ws) { const ws = this.ws; this.ws = null; ws.close(); }
          this.connected = false;
          this.connecting = false;
          this.room = null;
          this._render();
          break;

        case 'room':
          this._onRoom(msg);
          break;

        case 'race':
          this._onRace(msg);
          break;

        case 'go':
          if (this.race) {
            this.race.goAt = msg.at;
            this._scheduleGo();
          }
          break;

        case 'snap':
          for (const s of msg.a) {
            const rem = this.remotes.get(s.id);
            if (rem) rem.push(s);
          }
          break;

        case 'left': {
          const rem = this.remotes.get(msg.id);
          if (rem) {
            this._toast(rem.name + ' left');
            rem.destroy();
            this.remotes.delete(msg.id);
          }
          break;
        }

        case 'fin':
          this._updateHud();
          break;

        case 'results':
          this.results = msg.list;
          this._showResults();
          break;

        case 'lobby':
          this._onBackToLobby();
          break;
      }
    }

    _onRoom(msg) {
      this.room = msg;
      // Keep the Remote set in line with the roster.
      const ids = new Set();
      for (const p of msg.players) {
        if (p.id === this.myId) continue;
        ids.add(p.id);
        let rem = this.remotes.get(p.id);
        if (!rem) {
          rem = new Remote(p);
          this.remotes.set(p.id, rem);
          if (this.drive && p.inRace) rem.attach(this.drive);
        } else {
          rem.name = p.name;
          rem.color = p.color;
          if (rem.car !== p.car && !rem.game) rem.car = p.car;
        }
      }
      for (const id of Array.from(this.remotes.keys())) {
        if (!ids.has(id)) { this.remotes.get(id).destroy(); this.remotes.delete(id); }
      }
      this._render();
      this._updateHud();
      if (this.results) this._showResults();
    }

    _onRace(msg) {
      this.race = { track: msg.track, raceId: msg.raceId, goAt: 0, finished: false };
      this.results = null;
      this.$results.addClass('mp-hidden');
      this.panelOpen = false;
      this._render();
      this._toast('Race starting on ' + (TRACK_NAMES[msg.track] || msg.track) + '...');
      this._goToTrack(msg.track);
    }

    _onBackToLobby() {
      this.race = null;
      this.results = null;
      this.detachDrive();
      this.$results.addClass('mp-hidden');
      this.$hud.addClass('mp-hidden');
      this.panelOpen = true;
      this._render();
      this._goHome();
    }

    // ------------------------------------------------------------- navigation

    _navigate(path) {
      Backbone.history.navigate(window.BASE_PATH + path, { trigger: true });
    }

    _goHome() {
      this._navigate('/');
    }

    _goToTrack(trackId) {
      const target = '/track/' + trackId + '/drive';
      // Navigating to the URL we're already on is a no-op, so bounce via home to
      // force a fresh drive view (and a fresh game) for the new race.
      if (this.drive || /\/drive$/.test(Backbone.history.fragment || '')) {
        this._goHome();
        setTimeout(() => this._navigate(target), 80);
      } else {
        this._navigate(target);
      }
    }

    // -------------------------------------------------------------- drive hooks

    // Called by the drive view when it is about to create a game: returns this
    // object if the drive should run as a multiplayer race.
    getActive(trackId) {
      return (this.connected && this.race && this.race.track === trackId) ? this : null;
    }

    attachDrive(view, progress) {
      this.detachDrive();
      const game = view.game;
      const D = this.drive = {
        view, progress, game, client: view.client, started: false,
        sendTimer: null, hudTimer: null, goTimer: null, tagUpdater: null
      };

      // Hold the car on the grid until the server says go.
      view.updateTimer = false;
      view.$countdown.text('Waiting for other drivers...').removeClass('fadeout');
      view.$runTimer.text('');
      game.simRate = 1e-9;          // > 0 so the sim still computes render poses, but never steps
      this._placeOnGrid();

      // The finish dialog: no restarts or "next track" in a race.
      view.$('.racecomplete center').html(
        '<span class="mp-wait">Waiting for the other drivers to finish...</span>');

      progress.on('advance', () => {
        if (!progress.isFinished() || !this.race || this.race.finished) return;
        this.race.finished = true;
        const times = progress.cpTimes;
        const time = times[times.length - 1] - game.startTime;
        this._send({ t: 'finish', time: r(time, 3) });
      });

      D.sendTimer = setInterval(() => this._sendState(), SEND_MS);
      D.hudTimer = setInterval(() => this._updateHud(), HUD_MS);
      D.tagUpdater = { update: (camera) => this._updateTags(camera) };
      view.client.add(D.tagUpdater, 30);

      this.remotes.forEach(rem => { if (this._isRacer(rem.id)) rem.attach(D); });

      this.$hud.removeClass('mp-hidden');
      this._updateHud();
      this._send({ t: 'loaded', raceId: this.race.raceId });
      if (this.race.goAt) this._scheduleGo();
    }

    detachDrive() {
      const D = this.drive;
      if (!D) return;
      this.drive = null;
      clearInterval(D.sendTimer);
      clearInterval(D.hudTimer);
      clearTimeout(D.goTimer);
      try { D.client.destroyObjects([D.tagUpdater]); } catch (e) { /* ignore */ }
      this.remotes.forEach(rem => rem.detach());
      $('#mp-tags').empty();
    }

    _isRacer(id) {
      const p = this.room && this.room.players.find(q => q.id === id);
      return !!(p && p.inRace);
    }

    _scheduleGo() {
      const D = this.drive;
      if (!D || D.started || !this.race || !this.race.goAt) return;
      clearTimeout(D.goTimer);
      const delay = Math.max(0, this.race.goAt - this._serverNow());
      D.goTimer = setTimeout(() => this._go(), delay);
    }

    _go() {
      const D = this.drive;
      if (!D || D.started) return;
      D.started = true;
      D.view.restartGame(true);   // starts the 3-2-1 countdown on every client together
      this._placeOnGrid();
    }

    // Stagger the starting positions so cars don't sit inside each other.
    _placeOnGrid() {
      const D = this.drive;
      if (!D || !this.room) return;
      const racers = this.room.players.filter(p => p.inRace).sort((a, b) => a.id - b.id);
      const n = racers.length;
      const idx = racers.findIndex(p => p.id === this.myId);
      if (n < 2 || idx < 0) return;

      const body = D.progress.vehicle.body;
      body.updateMatrices();
      const side = body.getLocToWorldVector(new Vec3(1, 0, 0)).clone().setZ(0).normalize();
      const back = body.getLocToWorldVector(new Vec3(0, 0, -1)).clone().setZ(0).normalize();
      const col = (idx % 2 === 0 ? -1 : 1) * 1.6;
      const row = Math.floor(idx / 2) * 5;
      body.pos.addScaledVector(side, col).addScaledVector(back, row);
      body.pos.z += 0.4;
      body.recordState();
    }

    _sendState() {
      const D = this.drive;
      if (!D || !this.connected) return;
      const v = D.progress.vehicle;
      const b = v.body;
      const msg = {
        t: 's',
        ts: Math.round(performance.now()),
        p: [r(b.pos.x, 2), r(b.pos.y, 2), r(b.pos.z, 2)],
        q: [r(b.ori.x, 4), r(b.ori.y, 4), r(b.ori.z, 4), r(b.ori.w, 4)],
        v: [r(b.linVel.x, 1), r(b.linVel.y, 1), r(b.linVel.z, 1)],
        w: v.wheels.map(w => [r(w.ridePos, 3), r(w.spinVel, 1)]),
        st: r(v.wheelTurnPos, 3),
        n: D.progress.nextCpIndex
      };
      if (v.cfg.wings) msg.x = [r(v.wingFold, 2), r(v.liftForce, 0), r(v.wingAileron, 3)];
      this._send(msg);
    }

    // -------------------------------------------------------------------- HUD

    _updateTags(camera) {
      const D = this.drive;
      if (!D) return;
      camera.updateMatrixWorld(true);
      camera.matrixWorldInverse.getInverse(camera.matrixWorld);
      const w = window.innerWidth, h = window.innerHeight;
      const v = new Vec3();
      this.remotes.forEach(rem => {
        if (!rem.tag) return;
        if (!rem.hasPos || rem.pos.z < -500) { rem.tag.hide(); return; }
        const dist = rem.pos.distanceTo(camera.position);
        v.copy(rem.pos);
        v.z += 2.2;
        v.project(camera);
        if (v.z > 1 || dist > 600 || Math.abs(v.x) > 1.1 || Math.abs(v.y) > 1.1) { rem.tag.hide(); return; }
        const scale = Math.max(0.65, Math.min(1, 40 / Math.max(dist, 1)));
        rem.tag.css({
          display: 'block',
          transform: 'translate(' + ((v.x * 0.5 + 0.5) * w) + 'px,' + ((-v.y * 0.5 + 0.5) * h) +
            'px) translate(-50%,-100%) scale(' + scale + ')'
        });
      });
    }

    // Race order: finishers by time, everyone else by checkpoints then distance to the next one.
    _standings() {
      const D = this.drive;
      if (!D || !this.room) return [];
      const cps = D.progress.checkpoints;
      const finishInfo = {};
      this.room.players.forEach(p => { finishInfo[p.id] = p; });
      const entries = [];

      const distTo = (pos, n) => {
        const cp = cps.at(n);
        if (!cp) return 0;
        return Math.hypot(pos.x - cp.pos[0], pos.y - cp.pos[1]);
      };

      const me = this._me();
      if (me) {
        const bp = D.progress.vehicle.body.pos;
        entries.push({
          id: me.id, name: me.name, color: me.color, me: true,
          cp: D.progress.nextCpIndex, dist: distTo(bp, D.progress.nextCpIndex),
          time: me.time
        });
      }
      this.remotes.forEach(rem => {
        const info = finishInfo[rem.id];
        if (!info || !info.inRace) return;
        entries.push({
          id: rem.id, name: rem.name, color: rem.color, me: false,
          cp: rem.nextCp, dist: rem.hasPos ? distTo(rem.pos, rem.nextCp) : 1e9,
          time: info.time
        });
      });
      entries.sort((a, b) => {
        const fa = a.time != null, fb = b.time != null;
        if (fa && fb) return a.time - b.time;
        if (fa) return -1;
        if (fb) return 1;
        if (a.cp !== b.cp) return b.cp - a.cp;
        return a.dist - b.dist;
      });
      return entries;
    }

    _updateHud() {
      const D = this.drive;
      if (!D || !this.room) return;
      const total = D.progress.checkpoints.length;
      const list = this._standings();
      const myPos = list.findIndex(e => e.me) + 1;
      this.$hudHead.html(list.length > 1 ?
        'Position <b>' + ordinal(myPos) + '</b> / ' + list.length : 'Multiplayer');
      let html = '';
      list.forEach((e, i) => {
        html += '<div class="mp-row' + (e.me ? ' mp-me' : '') + '">' +
          '<span class="mp-pos">' + (i + 1) + '</span>' +
          '<span class="mp-dot" style="background:' + esc(e.color) + '"></span>' +
          '<span class="mp-pname">' + esc(e.name) + '</span>' +
          '<span class="mp-pinfo">' + (e.time != null ? formatTime(e.time) : e.cp + '/' + total) + '</span>' +
          '</div>';
      });
      this.$hudList.html(html);
    }

    _showResults() {
      if (!this.results) return;
      let html = '<div class="mp-card"><h2>Results</h2><table>';
      this.results.forEach((e, i) => {
        html += '<tr class="' + (e.id === this.myId ? 'mp-me' : '') + '">' +
          '<td class="mp-pos">' + (i + 1) + '</td>' +
          '<td><span class="mp-dot" style="background:' + esc(e.color) + '"></span> ' + esc(e.name) + '</td>' +
          '<td class="mp-time">' + (e.time != null ? formatTime(e.time) : 'DNF') + '</td></tr>';
      });
      html += '</table><div class="mp-actions">';
      if (this._isHost()) html += '<button type="button" data-act="lobby">Back to lobby</button>';
      else html += '<span class="mp-wait">Waiting for the host... (returning to the lobby automatically)</span>';
      html += '<button type="button" class="mp-secondary" data-act="leave">Leave room</button></div></div>';
      this.$results.html(html).removeClass('mp-hidden');
    }

    // --------------------------------------------------------------- lobby UI

    _toast(text) {
      const $t = $('<div class="mp-toast-item"></div>').text(text).appendTo(this.$toast);
      setTimeout(() => $t.addClass('mp-toast-out'), 3000);
      setTimeout(() => $t.remove(), 3600);
    }

    _render() {
      this.$toggle.toggleClass('mp-active', this.connected);
      this.$toggle.text(this.connected && this.room ? 'Room ' + this.room.code : 'Multiplayer');
      this.$panel.toggleClass('mp-hidden', !this.panelOpen);
      if (!this.panelOpen) return;
      // Don't clobber text the user is typing while the roster updates.
      const active = document.activeElement;
      if (active && this.$panel[0].contains(active) && active.tagName === 'INPUT' && !this.room) return;

      let html = '<div class="mp-head"><b>Multiplayer</b>' +
        '<a href="#" class="mp-close" data-act="close">&times;</a></div><div class="mp-body">';

      if (!this.connected || !this.room) {
        html += this._joinHtml();
      } else {
        html += this._lobbyHtml();
      }
      html += '</div>';
      this.$panel.html(html);
    }

    _joinHtml() {
      const name = store.get('mp.name', '');
      const server = store.get('mp.server', '');
      return (
        '<p class="mp-hint">Race against friends in real time. Enter a room code to join a room, ' +
        'or leave it blank to create one.</p>' +
        '<label>Your name<input id="mp-name" maxlength="16" value="' + esc(name) + '" placeholder="Driver"></label>' +
        '<label>Room code<input id="mp-room" maxlength="8" placeholder="e.g. ABCD (blank = new room)" ' +
          'style="text-transform:uppercase"></label>' +
        '<details><summary>Advanced</summary>' +
          '<label>Server<input id="mp-server" value="' + esc(server) + '" placeholder="' +
          esc(this._defaultServer()) + '"></label></details>' +
        (this.message ? '<div class="mp-error">' + esc(this.message) + '</div>' : '') +
        '<div class="mp-actions"><button type="button" data-act="join"' +
          (this.connecting ? ' disabled' : '') + '>' +
          (this.connecting ? 'Connecting...' : 'Join / create room') + '</button></div>');
    }

    _lobbyHtml() {
      const room = this.room;
      const host = this._isHost();
      const me = this._me();
      const inProgress = room.state !== 'lobby';
      let html = '<div class="mp-roomcode">Room <b>' + esc(room.code) + '</b> ' +
        '<a href="#" data-act="copy">copy</a></div>';

      html += '<div class="mp-players">';
      room.players.forEach(p => {
        html += '<div class="mp-row' + (p.id === this.myId ? ' mp-me' : '') + '">' +
          '<span class="mp-dot" style="background:' + esc(p.color) + '"></span>' +
          '<span class="mp-pname">' + esc(p.name) + (p.id === room.host ? ' <i>(host)</i>' : '') + '</span>' +
          '<span class="mp-pinfo">' + (inProgress ? (p.inRace ? 'racing' : 'waiting') :
            (p.ready ? 'ready' : '')) + '</span></div>';
      });
      html += '</div>';

      const trackName = id => esc(TRACK_NAMES[id] || id);
      if (host && !inProgress) {
        html += '<label>Track<select id="mp-track">' +
          room.tracks.map(id => '<option value="' + esc(id) + '"' +
            (id === room.track ? ' selected' : '') + '>' + trackName(id) + '</option>').join('') +
          '</select></label>';
      } else {
        html += '<div class="mp-hint">Track: <b>' + trackName(room.track) + '</b></div>';
      }
      html += '<div class="mp-hint">Car: <b>' + esc(this._carId()) + '</b> (change it from the menu)</div>';

      html += '<div class="mp-actions">';
      if (inProgress) {
        html += '<span class="mp-wait">Race in progress - you will join the next one.</span>';
      } else {
        html += '<button type="button" class="mp-secondary" data-act="ready">' +
          (me && me.ready ? 'Not ready' : 'Ready') + '</button>';
        if (host) html += '<button type="button" data-act="start">Start race</button>';
        else html += '<span class="mp-wait">Waiting for the host to start...</span>';
      }
      html += '<button type="button" class="mp-secondary" data-act="leave">Leave</button></div>';
      return html;
    }
  }

  const MP = new Multiplayer();
  return MP;
});
