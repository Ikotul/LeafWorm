#!/usr/bin/env node
// Leaf Worm multiplayer server.
// No dependencies: plain Node.js http + a minimal WebSocket implementation.
// Run:  node server.js          (port 8080)
//       PORT=3000 node server.js

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';

// ---------- game settings ----------
const COLS = 40;
const ROWS = 30;
const TICK_MS = 110;
const MAX_PLAYERS = 8;
const START_LEN = 4;
const RESPAWN_DELAY_MS = 2000;
const SPAWN_WAIT_MS = 3000;  // a new worm waits this long (or until a key press) before moving
const LEAF_POINTS = 10;
const LEAVES_PER_EXTRA = 5;  // every 5 leaves eaten, one more leaf grows on the board
const MAX_EXTRA_LEAVES = 12;
const BONUS_LEAF_MS = 20000;  // golden leaves from dead worms wither after this long
const KILL_POINTS = 25;

const COLORS = [
  { name: 'orange', hue: 28 },
  { name: 'sky',    hue: 200 },
  { name: 'yellow', hue: 52 },
  { name: 'pink',   hue: 330 },
  { name: 'cyan',   hue: 175 },
  { name: 'red',    hue: 0 },
  { name: 'violet', hue: 265 },
  { name: 'lime',   hue: 95 },
];

const DIRS = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
};

// ---------- game state ----------
const players = new Map(); // id -> player
let leaves = [];
let poisons = [];
let events = [];           // kill feed / messages for the next broadcast
let nextId = 1;
let leavesEaten = 0;       // since the arena was last empty

const key = (x, y) => x + ',' + y;

function alivePlayers() {
  return [...players.values()].filter(p => p.alive);
}

function occupiedSet() {
  const s = new Set();
  for (const p of players.values()) if (p.alive) p.body.forEach(c => s.add(key(c.x, c.y)));
  leaves.forEach(c => s.add(key(c.x, c.y)));
  poisons.forEach(c => s.add(key(c.x, c.y)));
  return s;
}

function farFromHeads(x, y, dist) {
  return alivePlayers().every(p => Math.abs(p.body[0].x - x) + Math.abs(p.body[0].y - y) >= dist);
}

function randomFreeCell(minHeadDist = 0) {
  const taken = occupiedSet();
  for (let i = 0; i < 3000; i++) {
    const x = Math.floor(Math.random() * COLS);
    const y = Math.floor(Math.random() * ROWS);
    if (taken.has(key(x, y))) continue;
    if (!farFromHeads(x, y, minHeadDist)) continue;
    return { x, y };
  }
  return null;
}

function extraLeaves() { return Math.min(MAX_EXTRA_LEAVES, Math.floor(leavesEaten / LEAVES_PER_EXTRA)); }
function targetLeaves() { return 3 + players.size + extraLeaves(); }
function targetPoisons() { return 5 + players.size * 2; }

function refillItems() {
  // golden leaves left by dead worms wither, and do not count towards the normal leaves
  const now = Date.now();
  leaves = leaves.filter(l => !l.bonus || l.expires > now);
  let regular = leaves.filter(l => !l.bonus).length;
  while (regular < targetLeaves()) {
    const c = randomFreeCell(2);
    if (!c) break;
    leaves.push({ ...c, a: Math.round(Math.random() * 628) / 100 });
    regular++;
  }
  while (poisons.length < targetPoisons()) {
    const c = randomFreeCell(6);
    if (!c) break;
    poisons.push(c);
  }
  // shrink poison count when players leave
  while (poisons.length > targetPoisons()) poisons.pop();
}

// Find a spot with a free straight run so the worm does not spawn into danger.
function findSpawn() {
  const taken = occupiedSet();
  const dirNames = Object.keys(DIRS);
  for (let i = 0; i < 4000; i++) {
    const hx = 3 + Math.floor(Math.random() * (COLS - 6));
    const hy = 3 + Math.floor(Math.random() * (ROWS - 6));
    // face towards the middle of the board so there is room to react
    const ox = COLS / 2 - hx, oy = ROWS / 2 - hy;
    const dname = i > 2000
      ? dirNames[Math.floor(Math.random() * 4)]
      : Math.abs(ox) / COLS > Math.abs(oy) / ROWS ? (ox > 0 ? 'right' : 'left') : (oy > 0 ? 'down' : 'up');
    const d = DIRS[dname];
    const body = [];
    let ok = true;
    for (let k = 0; k < START_LEN; k++) {
      const x = hx - d.x * k, y = hy - d.y * k;
      if (x < 0 || y < 0 || x >= COLS || y >= ROWS || taken.has(key(x, y))) { ok = false; break; }
      body.push({ x, y });
    }
    if (!ok) continue;
    // 6 free cells ahead
    for (let k = 1; k <= 6; k++) {
      const x = hx + d.x * k, y = hy + d.y * k;
      if (x < 0 || y < 0 || x >= COLS || y >= ROWS || taken.has(key(x, y))) { ok = false; break; }
    }
    if (!ok || !farFromHeads(hx, hy, 8)) continue;
    return { body, dir: dname };
  }
  return null;
}

function spawn(p) {
  const s = findSpawn();
  if (!s) { p.respawnAt = Date.now() + 500; return false; }
  p.body = s.body;
  p.dir = s.dir;
  p.queue = [];
  p.grow = 0;
  p.alive = true;
  p.score = 0;
  p.respawnAt = 0;
  p.started = false;
  p.idleUntil = Date.now() + SPAWN_WAIT_MS;
  return true;
}

function kill(p, reason, killer) {
  p.alive = false;
  p.deaths++;
  p.lastLength = p.body.length;
  p.lastScore = p.score;
  p.best = Math.max(p.best, p.score);
  p.respawnAt = Date.now() + RESPAWN_DELAY_MS;
  // the dead worm's body turns into leaves (every other segment)
  p.body.forEach((c, i) => {
    if (i % 2 === 0 && c.x >= 0 && c.y >= 0 && c.x < COLS && c.y < ROWS) {
      leaves.push({ x: c.x, y: c.y, a: Math.round(Math.random() * 628) / 100, bonus: true, expires: Date.now() + BONUS_LEAF_MS });
    }
  });
  p.deathAt = { x: p.body[0].x, y: p.body[0].y };
  p.body = [];
  if (killer && killer !== p) {
    killer.score += KILL_POINTS;
    killer.kills++;
  }
  events.push({ type: 'death', id: p.id, name: p.name, reason, killer: killer ? killer.name : null });
}

function tick() {
  const now = Date.now();
  // freshly spawned worms wait in place until their player presses a key (or a timeout)
  for (const p of alivePlayers()) {
    if (!p.started && (p.queue.length || now >= p.idleUntil)) p.started = true;
  }
  const all = alivePlayers();
  const alive = all.filter(p => p.started);

  // 1. work out where every head wants to go
  const moves = new Map();
  for (const p of alive) {
    if (p.queue.length) p.dir = p.queue.shift();
    const d = DIRS[p.dir];
    const head = p.body[0];
    const nh = { x: head.x + d.x, y: head.y + d.y };
    const leafIdx = leaves.findIndex(l => l.x === nh.x && l.y === nh.y);
    moves.set(p, { nh, eats: leafIdx >= 0, growing: p.grow > 0 || leafIdx >= 0 });
  }

  // 2. which cells will be occupied by bodies after the move (tails that move away are free)
  const owner = new Map(); // cell -> player
  for (const p of all) {
    const m = moves.get(p);
    const body = !m || m.growing ? p.body : p.body.slice(0, -1);
    body.forEach(c => owner.set(key(c.x, c.y), p));
  }

  // 3. head-on collisions: two heads into the same cell
  const headCount = new Map();
  for (const p of alive) {
    const k = key(moves.get(p).nh.x, moves.get(p).nh.y);
    headCount.set(k, (headCount.get(k) || []).concat(p));
  }

  // 4. decide deaths simultaneously
  const deaths = [];
  for (const p of alive) {
    const { nh } = moves.get(p);
    const k = key(nh.x, nh.y);
    if (nh.x < 0 || nh.y < 0 || nh.x >= COLS || nh.y >= ROWS) {
      deaths.push([p, 'hit the wall']);
    } else if (poisons.some(c => c.x === nh.x && c.y === nh.y)) {
      deaths.push([p, 'ate poison']);
    } else if (owner.has(k)) {
      const o = owner.get(k);
      if (o === p) deaths.push([p, 'bit its own tail']);
      else deaths.push([p, 'crashed into ' + o.name, o]);
    } else if (headCount.get(k).length > 1) {
      const others = headCount.get(k).filter(o => o !== p).map(o => o.name).join(', ');
      deaths.push([p, 'head-on with ' + others]);
    }
  }
  const dead = new Set(deaths.map(d => d[0]));

  // 5. move survivors
  for (const p of alive) {
    if (dead.has(p)) continue;
    const m = moves.get(p);
    p.body.unshift(m.nh);
    if (m.eats) {
      const idx = leaves.findIndex(l => l.x === m.nh.x && l.y === m.nh.y);
      if (idx >= 0) leaves.splice(idx, 1);
      p.grow += 1;
      p.score += LEAF_POINTS;
      events.push({ type: 'eat', id: p.id, x: m.nh.x, y: m.nh.y });
      const before = extraLeaves();
      leavesEaten++;
      if (extraLeaves() > before) events.push({ type: 'grow', count: targetLeaves() });
    }
    if (p.grow > 0) p.grow--; else p.body.pop();
    p.best = Math.max(p.best, p.score);
  }
  for (const [p, reason, killer] of deaths) kill(p, reason, killer || null);

  // 6. respawns for those who asked, and items
  for (const p of players.values()) {
    if (!p.alive && p.wantsRespawn && now >= p.respawnAt) {
      p.wantsRespawn = false;
      spawn(p);
    }
  }
  refillItems();
  broadcast();
}

// ---------- networking ----------

function snapshot() {
  return {
    t: 'state',
    worms: [...players.values()].map(p => ({
      id: p.id,
      name: p.name,
      hue: p.hue,
      alive: p.alive,
      dir: p.dir,
      body: p.body.map(c => [c.x, c.y]),
      score: p.score,
      best: p.best,
      kills: p.kills,
      deaths: p.deaths,
      respawnIn: p.alive ? 0 : Math.max(0, p.respawnAt - Date.now()),
      waiting: p.alive && !p.started ? Math.max(0, p.idleUntil - Date.now()) : 0,
    })),
    leaves: leaves.map(l => [l.x, l.y, l.a, l.bonus ? 1 : 0]),
    poisons: poisons.map(c => [c.x, c.y]),
    events,
  };
}

function broadcast() {
  const msg = JSON.stringify(snapshot());
  events = [];
  for (const p of players.values()) p.send(msg);
  for (const s of spectators) s.send(msg);
}

const spectators = new Set();

function onMessage(conn, raw) {
  let m;
  try { m = JSON.parse(raw); } catch { return; }
  if (!m || typeof m !== 'object') return;

  if (m.t === 'join' && !conn.player) {
    if (players.size >= MAX_PLAYERS) {
      conn.send(JSON.stringify({ t: 'full', max: MAX_PLAYERS }));
      return;
    }
    const usedHues = new Set([...players.values()].map(p => p.hue));
    const color = COLORS.find(c => !usedHues.has(c.hue)) || COLORS[0];
    let name = String(m.name || '').replace(/[^\p{L}\p{N} _.-]/gu, '').trim().slice(0, 14);
    if (!name) name = 'Worm ' + nextId;
    const p = {
      id: nextId++,
      name,
      hue: color.hue,
      body: [],
      dir: 'right',
      queue: [],
      grow: 0,
      alive: false,
      score: 0,
      best: 0,
      kills: 0,
      deaths: 0,
      respawnAt: 0,
      wantsRespawn: true,
      send: conn.send,
    };
    conn.player = p;
    spectators.delete(conn);
    players.set(p.id, p);
    spawn(p);
    p.wantsRespawn = false;
    refillItems();
    events.push({ type: 'join', name: p.name });
    conn.send(JSON.stringify({ t: 'welcome', id: p.id, cols: COLS, rows: ROWS, tick: TICK_MS }));
    log(`${p.name} joined (${players.size}/${MAX_PLAYERS})`);
    return;
  }

  const p = conn.player;
  if (!p) return;

  if (m.t === 'dir' && DIRS[m.d] && p.alive) {
    const last = p.queue.length ? p.queue[p.queue.length - 1] : p.dir;
    const a = DIRS[last], b = DIRS[m.d];
    if (a.x === -b.x && a.y === -b.y) return; // no reversing
    if (!p.started) p.started = true;          // any key press gets a waiting worm going
    if (last === m.d) return;
    if (p.queue.length < 3) p.queue.push(m.d);
  } else if (m.t === 'respawn' && !p.alive) {
    p.wantsRespawn = true;
  }
}

function onClose(conn) {
  spectators.delete(conn);
  const p = conn.player;
  if (!p) return;
  if (p.alive) kill(p, 'left the game');
  players.delete(p.id);
  if (players.size === 0) leavesEaten = 0;
  events.push({ type: 'leave', name: p.name });
  log(`${p.name} left (${players.size}/${MAX_PLAYERS})`);
}

// Minimal RFC 6455 WebSocket server side (text frames, ping/pong, close).
function upgrade(req, socket) {
  const wsKey = req.headers['sec-websocket-key'];
  if (!wsKey || (req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.destroy();
    return;
  }
  const accept = crypto.createHash('sha1')
    .update(wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  socket.setNoDelay(true);

  let buf = Buffer.alloc(0);
  let closed = false;
  let fragments = [];

  const sendFrame = (opcode, payload) => {
    if (closed || socket.destroyed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2);
    }
    socket.write(Buffer.concat([header, payload]));
  };

  const conn = {
    player: null,
    send: (text) => sendFrame(0x1, Buffer.from(text)),
  };
  spectators.add(conn);

  const finish = () => {
    if (closed) return;
    closed = true;
    onClose(conn);
    socket.destroy();
  };

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2); off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2)); off = 10;
      }
      if (len > 64 * 1024) return finish(); // clients only send tiny messages
      const maskOff = off;
      if (masked) off += 4;
      if (buf.length < off + len) return;
      let payload = buf.subarray(off, off + len);
      if (masked) {
        const mask = buf.subarray(maskOff, maskOff + 4);
        payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
      }
      buf = buf.subarray(off + len);

      if (opcode === 0x8) { sendFrame(0x8, Buffer.alloc(0)); return finish(); }
      if (opcode === 0x9) { sendFrame(0xA, payload); continue; }
      if (opcode === 0xA) continue;
      if (opcode === 0x1 || opcode === 0x0) {
        fragments.push(payload);
        if (fin) {
          const text = Buffer.concat(fragments).toString('utf8');
          fragments = [];
          onMessage(conn, text);
        }
      }
    }
  });
  socket.on('close', finish);
  socket.on('end', finish);
  socket.on('error', finish);
}

// ---------- http ----------
const FILES = {
  '/': 'multiplayer.html',
  '/index.html': 'multiplayer.html',
  '/multiplayer.html': 'multiplayer.html',
  '/solo': 'index.html',
  '/solo.html': 'index.html',
};

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const file = FILES[url];
  if (!file) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  fs.readFile(path.join(__dirname, file), (err, data) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Could not read ' + file);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(data);
  });
});

server.on('upgrade', (req, socket) => {
  if (req.url.split('?')[0] !== '/ws') { socket.destroy(); return; }
  upgrade(req, socket);
});

function log(msg) {
  console.log(new Date().toLocaleTimeString() + '  ' + msg);
}

server.listen(PORT, HOST, () => {
  console.log('\n  🍃 Leaf Worm multiplayer server is running\n');
  console.log(`  On this computer:   http://localhost:${PORT}`);
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) console.log(`  For other players:  http://${a.address}:${PORT}`);
    }
  }
  console.log(`\n  Up to ${MAX_PLAYERS} players. Press Ctrl+C to stop.\n`);
  setInterval(tick, TICK_MS);
});
