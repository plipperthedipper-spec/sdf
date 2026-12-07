'use strict';
/*
 * Backrooms Online - multiplayer relay + static host.
 * Zero dependencies: only Node's built-in modules (Node 16+).
 *
 *   node server.js            -> http://localhost:3000   (PORT env var to change)
 *
 * Serves public/index.html (the game) and a WebSocket relay at /ws that
 * implements the room protocol the game client speaks (4 digit codes, up to
 * 10 players, host/join, player state, shots, kills, monster sync, chat, admin).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const MAX_PLAYERS = 10;
const MAX_ROOMS = parseInt(process.env.MAX_ROOMS, 10) || 500;
const MAX_FRAME = 8192;                 // bytes; the client itself drops anything > 4000 chars
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
const PUBLIC = path.join(__dirname, 'public');
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/* ------------------------------------------------------------------ helpers */
const log = (...a) => console.log(new Date().toISOString(), ...a);
const cleanName = n => (String(n == null ? '' : n).replace(/[^\p{L}\p{N} _.\-!?]/gu, '').trim().slice(0, 14)) || 'Player';
const cleanCol = c => /^#[0-9a-f]{6}$/i.test(c || '') ? String(c).toLowerCase() : '#e2d17d';
const num = (v, lo, hi, d = 0) => { v = +v; return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };
/* same hash the game uses to check the admin password client-side */
const h53 = (s, seed = 0) => { let a = 0xdeadbeef ^ seed, b = 0x41c6ce57 ^ seed; for (let i = 0, c; i < s.length; i++) { c = s.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); } a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909); b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909); return 4294967296 * (2097151 & b) + (a >>> 0); };
const ADMIN_HASH = 8126508826356420;

/* ------------------------------------------------------- minimal WebSocket */
function frame(op, payload) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | op, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}

class Peer {
  constructor(socket) {
    this.socket = socket; this.buf = Buffer.alloc(0); this.alive = true; this.closed = false;
    this.frags = []; this.fragOp = 0; this.fragLen = 0;
    this.tokens = 120; this.last = Date.now();   // token bucket: 60 msg/s sustained, 120 burst
    this.room = null; this.id = -1;
    socket.setNoDelay(true);
    socket.on('data', d => this.onData(d));
    socket.on('close', () => this.onClose());
    socket.on('error', () => this.onClose());
  }
  send(obj) {
    if (this.closed) return;
    const s = typeof obj === 'string' ? obj : JSON.stringify(obj);
    if (this.socket.writableLength > 1 << 20) return this.kill();   // client not draining: drop it
    try { this.socket.write(frame(1, Buffer.from(s))); } catch (e) { this.kill(); }
  }
  kill() { if (this.closed) return; try { this.socket.destroy(); } catch (e) {} this.onClose(); }
  close(code = 1000) { if (this.closed) return; try { const b = Buffer.alloc(2); b.writeUInt16BE(code); this.socket.end(frame(8, b)); } catch (e) {} setTimeout(() => this.kill(), 500).unref(); }
  onData(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      const b = this.buf; if (b.length < 2) return;
      const fin = !!(b[0] & 0x80), op = b[0] & 0x0f, masked = !!(b[1] & 0x80);
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; const L = b.readBigUInt64BE(2); if (L > BigInt(MAX_FRAME)) return this.close(1009); len = Number(L); off = 10; }
      if (!masked) return this.close(1002);                 // clients must mask
      if (len > MAX_FRAME) return this.close(1009);
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4), data = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < len; i++) data[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);
      if (op >= 8) {                                         // control frames
        if (op === 8) { this.close(1000); return; }
        if (op === 9) { try { this.socket.write(frame(10, data)); } catch (e) {} }
        if (op === 10) this.alive = true;
        continue;
      }
      if (op === 1 || op === 2) { this.fragOp = op; this.frags = [data]; this.fragLen = len; }
      else if (op === 0) { this.frags.push(data); this.fragLen += len; }
      else return this.close(1002);
      if (this.fragLen > MAX_FRAME) return this.close(1009);
      if (fin) {
        const full = Buffer.concat(this.frags); this.frags = []; this.fragLen = 0;
        if (this.fragOp === 1) this.onText(full.toString('utf8'));
      }
    }
  }
  onText(s) {
    const now = Date.now();
    this.tokens = Math.min(120, this.tokens + (now - this.last) * 0.06); this.last = now;
    if (this.tokens < 1) return;                             // silently drop floods
    this.tokens -= 1;
    let m; try { m = JSON.parse(s); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    try { handle(this, m); } catch (e) { log('handler error', e && e.stack || e); }
  }
  onClose() {
    if (this.closed) return; this.closed = true;
    try { this.socket.destroy(); } catch (e) {}
    leave(this);
  }
}

/* -------------------------------------------------------------------- rooms */
const rooms = new Map();            // code -> { code, host: Peer, peers: Map(id->Peer) }

function newCode() {
  for (let i = 0; i < 200; i++) {
    const c = String(crypto.randomInt(0, 10000)).padStart(4, '0');
    if (!rooms.has(c)) return c;
  }
  return null;
}
function roster(room) {
  const list = [];
  for (const [id, p] of room.peers) list.push({ id, n: p.name, c: p.col });
  return list.sort((a, b) => a.id - b.id);
}
function bcast(room, obj, except) {
  const s = JSON.stringify(obj);
  for (const p of room.peers.values()) if (p !== except) p.send(s);
}
function sendRoster(room) { bcast(room, { t: 'roster', list: roster(room) }); }
function leave(p) {
  const room = p.room; if (!room) return;
  p.room = null;
  room.peers.delete(p.id);
  if (room.host === p) {                                   // host gone -> room closes
    bcast(room, { t: 'closed' });
    for (const q of room.peers.values()) { q.room = null; q.close(1000); }
    rooms.delete(room.code);
    log(`room ${room.code} closed (host left)`);
  } else if (room.peers.size) {
    sendRoster(room);
    log(`room ${room.code}: player ${p.id} left (${room.peers.size} left)`);
  } else rooms.delete(room.code);
}
function addPeer(room, p, name, col) {
  for (let id = 0; id < MAX_PLAYERS; id++) {
    if (!room.peers.has(id)) { p.id = id; p.room = room; p.name = cleanName(name); p.col = cleanCol(col); room.peers.set(id, p); return true; }
  }
  return false;
}

function handle(p, m) {
  const room = p.room;
  switch (m.t) {
    case 'host': {
      if (room) return;
      if (rooms.size >= MAX_ROOMS) return p.send({ t: 'err', m: 'The server is full right now. Try again in a minute.' });
      const code = newCode(); if (!code) return p.send({ t: 'err', m: 'Could not create a room. Try again.' });
      const r = { code, host: p, peers: new Map() };
      rooms.set(code, r); addPeer(r, p, m.n, m.c); r.host = p;
      p.send({ t: 'hosted', code, id: p.id }); sendRoster(r);
      log(`room ${code} created`);
      return;
    }
    case 'join': {
      if (room) return;
      const code = String(m.code == null ? '' : m.code);
      const r = /^\d{4}$/.test(code) ? rooms.get(code) : null;
      if (!r) return p.send({ t: 'err', m: 'No room with that code. Check the 4 digits.' });
      if (!addPeer(r, p, m.n, m.c)) return p.send({ t: 'err', m: 'That room is full (10 players max).' });
      p.send({ t: 'joined', code, id: p.id }); sendRoster(r);
      log(`room ${code}: player ${p.id} joined (${r.peers.size})`);
      return;
    }
  }
  if (!room) return;
  switch (m.t) {
    case 'start': {
      if (room.host !== p) return;
      if (room.peers.size < 2) return p.send({ t: 'err', m: 'Wait for at least one friend to join.' });
      if (!m.cfg || typeof m.cfg !== 'object') return;
      const cfg = {};
      for (const k of Object.keys(m.cfg).slice(0, 20)) { const v = m.cfg[k]; if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') cfg[k] = typeof v === 'string' ? v.slice(0, 40) : v; }
      bcast(room, { t: 'start', seed: (+m.seed >>> 0), cfg, mode: String(m.mode || '').slice(0, 12) }, p);
      return;
    }
    case 'p': {
      bcast(room, { t: 'p', id: p.id, x: num(m.x, -1e5, 1e5), y: num(m.y, -1e5, 1e5), r: num(m.r, -1e4, 1e4), c: num(m.c, 0, 5),
        hp: num(m.hp, 0, 9999), pv: num(m.pv, 0, 9999), pm: num(m.pm, 0, 9999), ar: num(m.ar, 0, 9999) }, p);
      return;
    }
    case 'shot': {
      bcast(room, { t: 'shot', id: p.id, x: num(m.x, -1e5, 1e5), y: num(m.y, -1e5, 1e5), dx: num(m.dx, -2, 2), dz: num(m.dz, -2, 2),
        d: num(m.d, 1, 120, 20), w: String(m.w || '').slice(0, 24) }, p);
      return;
    }
    case 'ev': {
      const o = { t: 'ev', id: p.id, e: m.e === 'dead' ? 'dead' : 'win' };
      if (m.k != null && Number.isInteger(+m.k) && room.peers.has(+m.k)) { o.k = +m.k; o.w = String(m.w || '').slice(0, 24); }
      bcast(room, o, p);
      return;
    }
    case 'ms': {                                           // monster snapshot from a group host
      if (!Array.isArray(m.m)) return;
      const arr = m.m.slice(0, 3).map(a => Array.isArray(a) ? a.slice(0, 8).map(v => num(v, -1e5, 1e5)) : []);
      bcast(room, { t: 'ms', f: p.id, id: p.id, g: num(m.g, 0, 15) | 0, m: arr }, p);
      return;
    }
    case 'mh': {                                           // hit on a monster, routed to that group's host
      const to = room.peers.get(+m.to | 0); if (!to || to === p) return;
      to.send({ t: 'mh', f: p.id, id: p.id, to: to.id, i: num(m.i, 0, 2) | 0, d: num(m.d, 0, 3000), st: num(m.st, 0, 4), r: m.r ? 1 : 0 });
      return;
    }
    case 'chat': {
      const txt = String(m.m == null ? '' : m.m).slice(0, 200); if (!txt) return;
      bcast(room, { t: 'chat', id: p.id, m: txt }, p);
      return;
    }
    case 'agive': case 'admin': {                          // admin tools: password re-checked on the server
      if (typeof m.pw !== 'string' || h53(m.pw) !== ADMIN_HASH) return;
      const to = room.peers.get(+m.to | 0); if (!to) return;
      if (m.t === 'agive') to.send({ t: 'agive', what: String(m.what || '').slice(0, 24), n: num(m.n, 0, 1e6) | 0, gi: num(m.gi, 0, 999) | 0, from: p.name });
      else to.send({ t: 'admin', type: num(m.type, 0, 2) | 0, name: cleanName(m.name) });
      return;
    }
  }
}

/* ------------------------------------------------------------- static files */
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8', '.woff': 'font/woff', '.woff2': 'font/woff2', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav' };
const cache = new Map();            // file -> { raw, gz, type, etag }
function load(file) {
  let hit = cache.get(file);
  const st = fs.statSync(file);
  if (hit && hit.mtime === st.mtimeMs) return hit;
  const raw = fs.readFileSync(file), type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const compress = /^(text|application\/json|image\/svg)/.test(type);
  hit = { raw, gz: compress ? zlib.gzipSync(raw, { level: 9 }) : null, type, mtime: st.mtimeMs, etag: '"' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 20) + '"' };
  cache.set(file, hit); return hit;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, rooms: rooms.size })); }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  let p; try { p = decodeURIComponent(url.pathname); } catch (e) { res.writeHead(400); return res.end(); }
  if (p === '/' || p === '') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  let f; try { if (!fs.statSync(file).isFile()) throw 0; f = load(file); } catch (e) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
  const h = { 'Content-Type': f.type, ETag: f.etag, 'Cache-Control': p === '/index.html' ? 'no-cache' : 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' };
  if (req.headers['if-none-match'] === f.etag) { res.writeHead(304, h); return res.end(); }
  const useGz = f.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const body = useGz ? f.gz : f.raw;
  if (useGz) h['Content-Encoding'] = 'gzip';
  h['Content-Length'] = body.length; h.Vary = 'Accept-Encoding';
  res.writeHead(200, h); res.end(req.method === 'HEAD' ? undefined : body);
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://x');
  const key = req.headers['sec-websocket-key'];
  if (url.pathname !== '/ws' || !key || String(req.headers.upgrade).toLowerCase() !== 'websocket') { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.length && origin && !ALLOWED_ORIGINS.includes(origin)) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  const peer = new Peer(socket);
  peers.add(peer); socket.on('close', () => peers.delete(peer));
});

const peers = new Set();
/* keep-alive: proxies (Render, Railway, Cloudflare...) drop idle sockets, and half-dead clients must be reaped */
setInterval(() => {
  for (const p of peers) {
    if (!p.alive) { p.kill(); continue; }
    p.alive = false;
    try { p.socket.write(frame(9, Buffer.alloc(0))); } catch (e) { p.kill(); }
  }
}, 25000).unref();

server.on('clientError', (e, s) => { try { s.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (_) {} });
server.listen(PORT, HOST, () => log(`Backrooms Online listening on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`));
const bye = () => { log('shutting down'); for (const p of peers) p.close(1001); setTimeout(() => process.exit(0), 300).unref(); server.close(); };
process.on('SIGTERM', bye); process.on('SIGINT', bye);
