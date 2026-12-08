'use strict';
/*
 * Trigger Rally multiplayer server.
 *
 *  - Serves the game (../server/public) over HTTP, so one command hosts everything.
 *  - Runs a WebSocket relay at /mp. Every client simulates its own car; the
 *    server manages rooms, the race lifecycle (lobby -> loading -> racing ->
 *    results) and relays car state between players in the same room.
 *
 *  Usage:  npm install && npm start      (PORT=3000 by default)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const ROOT = path.resolve(__dirname, '..', 'server', 'public');

const MAX_PLAYERS = 8;
const SNAP_HZ = 20;
const LOAD_TIMEOUT_MS = 25000;     // wait this long for slow loaders before going anyway
const GO_DELAY_MS = 1000;          // lead time so every client can schedule the start together
const FINISH_GRACE_MS = 45000;     // after the first finisher, others have this long
const MAX_RACE_MS = 15 * 60 * 1000;
const RESULTS_MS = 30000;          // results screen auto-returns to the lobby after this
const TRACKS = ['RF87t6b6', 'uUJTPz6M', 'v3base2'];   // Cliffhanger, Forest meander, Base
const COLORS = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#42d4f4', '#f032e6', '#bfef45'];

// ---------------------------------------------------------------- static files

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.jade': 'text/plain; charset=utf-8',
  '.styl': 'text/plain; charset=utf-8',
  '.webapp': 'application/json'
};

// Unknown "page" URLs (e.g. /track/v3base2/drive) are bounced to the app root with
// the original path stashed in sessionStorage, exactly like 404.html does on GitHub Pages.
const REDIRECT_PAGE =
  '<!doctype html><html><head><script>' +
  'sessionStorage.redirect = location.pathname + location.search;' +
  'location.replace("/");' +
  '</script></head></html>';

function serveStatic(req, res) {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch (e) {
    res.writeHead(400); return res.end('Bad request');
  }
  if (urlPath === '/') urlPath = '/index.html';

  const filePath = path.normalize(path.join(ROOT, urlPath));
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) {
    res.writeHead(403); return res.end('Forbidden');
  }

  fs.stat(filePath, (err, st) => {
    if (!err && st.isFile()) {
      let type = MIME[path.extname(filePath).toLowerCase()];
      if (!type && urlPath.startsWith('/v1/')) type = 'application/json';  // extensionless API fixtures
      res.writeHead(200, {
        'Content-Type': type || 'application/octet-stream',
        'Content-Length': st.size,
        'Cache-Control': 'no-cache'
      });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(filePath).pipe(res);
    }
    if (urlPath.startsWith('/v1/') || path.extname(urlPath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end('{}');
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(REDIRECT_PAGE);
  });
}

const server = http.createServer(serveStatic);

// ------------------------------------------------------------------- rooms

const rooms = new Map();
let nextPlayerId = 1;

function now() { return Date.now(); }

function cleanName(name) {
  name = String(name || '').replace(/[^\w \-.]/g, '').trim().slice(0, 16);
  return name || 'Driver';
}

function cleanRoomCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

function randomRoomCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  for (;;) {
    let code = '';
    for (let i = 0; i < 4; ++i) code += letters[Math.floor(Math.random() * letters.length)];
    if (!rooms.has(code)) return code;
  }
}

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function broadcast(room, msg, exceptId) {
  const data = JSON.stringify(msg);
  for (const p of room.players.values()) {
    if (p.id !== exceptId && p.ws.readyState === 1) p.ws.send(data);
  }
}

function roomInfo(room) {
  return {
    t: 'room',
    code: room.code,
    host: room.hostId,
    state: room.state,
    track: room.track,
    tracks: TRACKS,
    raceId: room.raceId,
    players: Array.from(room.players.values()).map(p => ({
      id: p.id,
      name: p.name,
      color: p.color,
      car: p.car,
      ready: p.ready,
      inRace: p.inRace,
      finished: p.finishTime != null,
      time: p.finishTime
    }))
  };
}

function sendRoom(room) {
  broadcast(room, roomInfo(room));
}

function racers(room) {
  return Array.from(room.players.values()).filter(p => p.inRace);
}

function clearTimers(room) {
  clearTimeout(room.loadTimer);
  clearTimeout(room.graceTimer);
  clearTimeout(room.maxTimer);
  clearTimeout(room.resultsTimer);
  room.graceTimer = null;
}

function returnToLobby(room) {
  clearTimers(room);
  room.state = 'lobby';
  for (const p of room.players.values()) {
    p.inRace = false;
    p.loaded = false;
    p.ready = false;
    p.finishTime = null;
    p.state = null;
  }
  broadcast(room, { t: 'lobby' });
  sendRoom(room);
}

function startGo(room) {
  if (room.state !== 'loading') return;
  clearTimeout(room.loadTimer);
  room.state = 'racing';
  room.goAt = now() + GO_DELAY_MS;
  room.maxTimer = setTimeout(() => finishRace(room), MAX_RACE_MS);
  broadcast(room, { t: 'go', at: room.goAt });
  sendRoom(room);
}

function standings(room) {
  const list = racers(room).map(p => ({
    id: p.id, name: p.name, color: p.color, time: p.finishTime
  }));
  list.sort((a, b) => {
    if (a.time == null && b.time == null) return 0;
    if (a.time == null) return 1;
    if (b.time == null) return -1;
    return a.time - b.time;
  });
  return list;
}

function finishRace(room) {
  if (room.state !== 'racing') return;
  clearTimers(room);
  room.state = 'results';
  room.resultsTimer = setTimeout(() => returnToLobby(room), RESULTS_MS);
  broadcast(room, { t: 'results', list: standings(room) });
  sendRoom(room);
}

function checkLoaded(room) {
  if (room.state !== 'loading') return;
  if (racers(room).every(p => p.loaded)) startGo(room);
}

function checkAllFinished(room) {
  if (room.state !== 'racing') return;
  if (racers(room).every(p => p.finishTime != null)) finishRace(room);
}

function removePlayer(room, player) {
  room.players.delete(player.id);
  if (room.players.size === 0) {
    clearTimers(room);
    rooms.delete(room.code);
    return;
  }
  if (room.hostId === player.id) room.hostId = room.players.keys().next().value;
  broadcast(room, { t: 'left', id: player.id });
  sendRoom(room);
  if (room.state === 'loading') checkLoaded(room);
  if (room.state === 'racing') checkAllFinished(room);
  if (room.state === 'results' && room.players.size > 0 && racers(room).length === 0) returnToLobby(room);
}

// ------------------------------------------------------------ message handling

function handleMessage(ws, msg) {
  if (!msg || typeof msg.t !== 'string') return;

  if (msg.t === 'ping') {
    return send(ws, { t: 'pong', c: msg.c, s: now() });
  }

  if (msg.t === 'join') {
    if (ws.player) return;
    let code = cleanRoomCode(msg.room);
    let room = code && rooms.get(code);
    if (!room) {
      if (!code) code = randomRoomCode();
      room = {
        code, hostId: null, state: 'lobby', track: TRACKS[0], raceId: 0,
        players: new Map(), goAt: 0,
        loadTimer: null, graceTimer: null, maxTimer: null, resultsTimer: null
      };
      rooms.set(code, room);
    }
    if (room.players.size >= MAX_PLAYERS) {
      return send(ws, { t: 'error', msg: 'Room is full (' + MAX_PLAYERS + ' players max).' });
    }
    const used = new Set(Array.from(room.players.values()).map(p => p.color));
    const player = {
      id: nextPlayerId++,
      ws,
      room,
      name: cleanName(msg.name),
      car: typeof msg.car === 'string' ? msg.car.slice(0, 32) : 'ArbusuG',
      color: COLORS.find(c => !used.has(c)) || COLORS[0],
      ready: false, inRace: false, loaded: false, finishTime: null, state: null
    };
    ws.player = player;
    room.players.set(player.id, player);
    if (room.hostId == null) room.hostId = player.id;
    send(ws, { t: 'welcome', id: player.id, s: now() });
    sendRoom(room);
    return;
  }

  const player = ws.player;
  if (!player) return;
  const room = player.room;

  switch (msg.t) {
    case 'ready':
      if (room.state !== 'lobby') return;
      player.ready = !!msg.ready;
      return sendRoom(room);

    case 'car':
      if (room.state !== 'lobby') return;
      if (typeof msg.car === 'string') player.car = msg.car.slice(0, 32);
      return sendRoom(room);

    case 'track':
      if (room.state !== 'lobby' || player.id !== room.hostId) return;
      if (TRACKS.includes(msg.track)) room.track = msg.track;
      return sendRoom(room);

    case 'start': {
      if (room.state !== 'lobby' || player.id !== room.hostId) return;
      room.state = 'loading';
      room.raceId++;
      for (const p of room.players.values()) {
        p.inRace = true; p.loaded = false; p.finishTime = null; p.state = null;
      }
      room.loadTimer = setTimeout(() => startGo(room), LOAD_TIMEOUT_MS);
      broadcast(room, { t: 'race', track: room.track, raceId: room.raceId });
      return sendRoom(room);
    }

    case 'loaded':
      if (room.state !== 'loading' || !player.inRace || msg.raceId !== room.raceId) return;
      player.loaded = true;
      return checkLoaded(room);

    case 's':
      // Car state. Stored; the snapshot loop relays it to the others.
      if (room.state !== 'racing' && room.state !== 'loading') return;
      if (!player.inRace) return;
      player.state = msg;
      player.dirty = true;
      return;

    case 'finish': {
      if (room.state !== 'racing' || !player.inRace || player.finishTime != null) return;
      const time = Number(msg.time);
      if (!isFinite(time) || time <= 0 || time > 3600) return;
      player.finishTime = time;
      broadcast(room, { t: 'fin', id: player.id, time });
      sendRoom(room);
      if (!room.graceTimer) room.graceTimer = setTimeout(() => finishRace(room), FINISH_GRACE_MS);
      return checkAllFinished(room);
    }

    case 'lobby':
      // The host can end the results screen or abort a race.
      if (player.id === room.hostId && room.state !== 'lobby') {
        return returnToLobby(room);
      }
      return;
  }
}

// Relay loop: one batched snapshot per room per tick.
setInterval(() => {
  for (const room of rooms.values()) {
    if (room.state !== 'racing' && room.state !== 'loading') continue;
    const dirty = [];
    for (const p of room.players.values()) {
      if (p.dirty && p.state) { dirty.push(p); p.dirty = false; }
    }
    if (dirty.length === 0) continue;
    for (const target of room.players.values()) {
      const states = [];
      for (const p of dirty) {
        if (p.id === target.id) continue;
        const s = p.state;
        states.push({ id: p.id, ts: s.ts, p: s.p, q: s.q, v: s.v, w: s.w, st: s.st, n: s.n, x: s.x });
      }
      if (states.length) send(target.ws, { t: 'snap', a: states });
    }
  }
}, 1000 / SNAP_HZ);

// -------------------------------------------------------------- websocket glue

const wss = new WebSocketServer({ server, path: '/mp', maxPayload: 16 * 1024 });

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', data => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch (e) { return; }
    try { handleMessage(ws, msg); } catch (e) { console.error('handler error', e); }
  });
  ws.on('close', () => {
    if (ws.player) removePlayer(ws.player.room, ws.player);
  });
  ws.on('error', () => {});
});

// Drop dead connections.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 15000);

server.listen(PORT, () => {
  console.log('Trigger Rally multiplayer running on http://localhost:' + PORT);
  console.log('Players on your network can join via http://<your-ip>:' + PORT);
});
