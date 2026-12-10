'use strict';
// 영차영차 - 온라인 협동 물리 플랫포머 서버
// 외부 의존성 없음: HTTP 정적 서빙 + 직접 구현한 WebSocket(RFC 6455) + 방/게임 루프.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Game, DT } = require('./game');
const { LEVELS } = require('./levels');

const PORT = Number(process.env.PORT) || 3000;
const MAX_PLAYERS = Math.max(2, Math.min(8, Number(process.env.MAX_PLAYERS) || 4));
const PUBLIC = path.join(__dirname, 'public');
const COLORS = 8; // 클라이언트가 색을 8개까지 지원
const MAX_FRAME = 16 * 1024;

// ------------------------------------------------------------------ HTTP
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    res.writeHead(400); return res.end('bad request');
  }
  if (pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ok');
  }
  if (pathname === '/') pathname = '/index.html';
  const file = path.normalize(path.join(PUBLIC, pathname));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(data);
  });
});

// ------------------------------------------------------------------ WebSocket (최소 구현)
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class WS {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.frag = null; // 조각난 메시지 모으기
    this.open = true;
    this.alive = true;
    this.onmessage = null;
    this.onclose = null;
    socket.on('data', (d) => this.onData(d));
    socket.on('close', () => this.finish());
    socket.on('error', () => this.finish());
  }

  finish() {
    if (!this.open) return;
    this.open = false;
    clearTimeout(this.closeTimer);
    if (this.onclose) this.onclose();
  }

  onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const op = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2); off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        if (b.readUInt32BE(2) !== 0) return this.close(1009);
        len = b.readUInt32BE(6); off = 10;
      }
      if (len > MAX_FRAME) return this.close(1009);
      if (!masked) return this.close(1002); // 클라이언트 프레임은 반드시 마스킹
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4);
      const payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);

      if (op === 0x8) return this.close(1000);
      if (op === 0x9) { this.sendFrame(0xA, payload); continue; }
      if (op === 0xA) { this.alive = true; continue; }
      if (op === 0x1 || (op === 0x0 && this.frag)) {
        if (op === 0x1) this.frag = [];
        this.frag.push(payload);
        if (this.frag.reduce((n, x) => n + x.length, 0) > MAX_FRAME) return this.close(1009);
        if (fin) {
          const text = Buffer.concat(this.frag).toString('utf8');
          this.frag = null;
          if (this.onmessage) this.onmessage(text);
        }
      } else if (op !== 0x0) {
        return this.close(1003); // 바이너리 등은 지원 안 함
      }
    }
  }

  sendFrame(op, payload) {
    if (!this.open || this.socket.destroyed) return;
    const n = payload.length;
    let head;
    if (n < 126) head = Buffer.from([0x80 | op, n]);
    else if (n < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(n, 2); }
    else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeUInt32BE(n, 6); }
    this.socket.write(Buffer.concat([head, payload]));
  }

  send(str) { this.sendFrame(0x1, Buffer.from(str, 'utf8')); }
  // 느린 연결에는 스냅샷을 건너뛴다(밀리면 지연이 쌓이므로)
  sendDroppable(str) { if (this.socket.writableLength < 64 * 1024) this.send(str); }
  ping() { this.alive = false; this.sendFrame(0x9, Buffer.alloc(0)); }

  close(code = 1000) {
    if (!this.open) return;
    const p = Buffer.alloc(2); p.writeUInt16BE(code);
    this.sendFrame(0x8, p);
    this.closeTimer = setTimeout(() => this.socket.destroy(), 500);
    this.socket.end();
  }
}

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !key) {
    socket.destroy();
    return;
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  socket.setNoDelay(true);
  onConnection(new WS(socket));
});

// 연결 유지 확인(Render 등 프록시의 유휴 타임아웃 방지)
setInterval(() => {
  for (const c of clients.values()) {
    if (!c.ws.alive) { c.ws.socket.destroy(); continue; }
    c.ws.ping();
  }
}, 20000).unref();

// ------------------------------------------------------------------ 방 / 클라이언트
const clients = new Map(); // id -> client
const rooms = new Map(); // code -> Room
let nextId = 1;

function cleanName(s) {
  const t = String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 12);
  return t || '플레이어';
}

function makeCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  for (let tries = 0; tries < 50; tries++) {
    let c = '';
    for (let i = 0; i < 4; i++) c += letters[crypto.randomInt(letters.length)];
    if (!rooms.has(c)) return c;
  }
  return null;
}

class Room {
  constructor(code) {
    this.code = code;
    this.clients = new Map();
    this.host = 0;
    this.phase = 'lobby'; // 'lobby' | 'play'
    this.game = null;
    this.level = 0;
    this.snapTick = 0;
    this.runTicks = 0;
  }

  info() {
    return {
      t: 'room',
      code: this.code,
      host: this.host,
      phase: this.phase,
      level: this.level,
      max: MAX_PLAYERS,
      levels: LEVELS.map((l) => l.name),
      players: [...this.clients.values()].map((c) => ({ id: c.id, name: c.name, color: c.color })),
    };
  }

  broadcast(obj) {
    const s = JSON.stringify(obj);
    for (const c of this.clients.values()) c.ws.send(s);
  }

  levelMsg() {
    const lv = LEVELS[this.level];
    return { t: 'level', index: this.level, total: LEVELS.length, name: lv.name, hint: lv.hint, rows: lv.rows };
  }

  add(client) {
    const used = new Set([...this.clients.values()].map((c) => c.color));
    let color = 0;
    while (used.has(color)) color++;
    client.color = color % COLORS;
    client.room = this;
    this.clients.set(client.id, client);
    if (!this.host) this.host = client.id;
    if (this.phase === 'play' && this.game) {
      this.game.addPlayer(client.id, client.color);
      client.ws.send(JSON.stringify(this.levelMsg()));
    }
    this.broadcast(this.info());
  }

  remove(client) {
    this.clients.delete(client.id);
    client.room = null;
    if (this.game) this.game.removePlayer(client.id);
    if (!this.clients.size) { rooms.delete(this.code); return; }
    if (this.host === client.id) this.host = this.clients.keys().next().value;
    this.broadcast(this.info());
  }

  start(level, fresh) {
    this.level = Math.max(0, Math.min(LEVELS.length - 1, level | 0));
    this.phase = 'play';
    if (fresh) this.runTicks = 0;
    if (!this.game) {
      this.game = new Game(this.level);
      for (const c of this.clients.values()) this.game.addPlayer(c.id, c.color);
    } else {
      this.game.load(this.level);
    }
    this.broadcast(this.levelMsg());
    this.broadcast(this.info());
  }

  toLobby() {
    this.phase = 'lobby';
    this.game = null;
    this.broadcast(this.info());
  }

  step() {
    const g = this.game;
    if (!g) return;
    g.step();
    if (g.state !== 'cleared') this.runTicks++;
    if (g.events.length) {
      this.broadcast({ t: 'ev', e: g.events });
      g.events = [];
    }
    if (++this.snapTick % 2 === 0) {
      const s = JSON.stringify(g.snapshot());
      for (const c of this.clients.values()) c.ws.sendDroppable(s);
    }
    if (g.state === 'cleared' && g.clearT <= 0) {
      if (this.level + 1 < LEVELS.length) this.start(this.level + 1, false);
      else {
        this.broadcast({ t: 'allclear', seconds: Math.round(this.runTicks * DT) });
        this.toLobby();
      }
    }
  }
}

function send(c, obj) { c.ws.send(JSON.stringify(obj)); }

function leaveRoom(c) {
  if (c.room) c.room.remove(c);
}

function onConnection(ws) {
  if (clients.size > 2000) { ws.close(1013); return; }
  const c = { id: nextId++, ws, name: '플레이어', color: 0, room: null, msgs: 0, winStart: Date.now() };
  clients.set(c.id, c);
  send(c, { t: 'hello', id: c.id, max: MAX_PLAYERS });

  ws.onmessage = (text) => {
    // 초당 메시지 수 제한(악의적 연결 방지)
    const now = Date.now();
    if (now - c.winStart > 1000) { c.winStart = now; c.msgs = 0; }
    if (++c.msgs > 120) return;
    let m;
    try { m = JSON.parse(text); } catch { return; }
    if (!m || typeof m !== 'object') return;
    handle(c, m);
  };
  ws.onclose = () => {
    leaveRoom(c);
    clients.delete(c.id);
  };
}

function handle(c, m) {
  switch (m.t) {
    case 'input': {
      const r = c.room;
      if (r && r.game) r.game.setInput(c.id, m);
      break;
    }
    case 'ping':
      send(c, { t: 'pong', ts: m.ts });
      break;
    case 'create': {
      leaveRoom(c);
      c.name = cleanName(m.name);
      const code = makeCode();
      if (!code) return send(c, { t: 'err', msg: '방을 만들 수 없어요. 잠시 후 다시 시도해 주세요.' });
      const room = new Room(code);
      rooms.set(code, room);
      room.add(c);
      break;
    }
    case 'join': {
      c.name = cleanName(m.name);
      const code = String(m.code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
      const room = rooms.get(code);
      if (!room) return send(c, { t: 'err', msg: `'${code || '?'}' 방을 찾을 수 없어요.` });
      if (room === c.room) return;
      if (room.clients.size >= MAX_PLAYERS) return send(c, { t: 'err', msg: `방이 가득 찼어요 (최대 ${MAX_PLAYERS}명).` });
      leaveRoom(c);
      room.add(c);
      break;
    }
    case 'leave':
      leaveRoom(c);
      send(c, { t: 'left' });
      break;
    case 'start': {
      const r = c.room;
      if (r && r.host === c.id) r.start(Number(m.level) || 0, true);
      break;
    }
    case 'lobby': {
      const r = c.room;
      if (r && r.host === c.id) r.toLobby();
      break;
    }
    case 'restart': {
      const r = c.room;
      if (r && r.game) r.game.toggleVote(c.id);
      break;
    }
    default:
  }
}

// ------------------------------------------------------------------ 게임 루프 (60Hz 고정 스텝)
const STEP_MS = 1000 / 60;
let last = process.hrtime.bigint();
let acc = 0;
setInterval(() => {
  const now = process.hrtime.bigint();
  acc += Math.min(Number(now - last) / 1e6, 100);
  last = now;
  while (acc >= STEP_MS) {
    for (const room of rooms.values()) if (room.phase === 'play') room.step();
    acc -= STEP_MS;
  }
}, 8);

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => console.log(`영차영차 서버 시작: http://localhost:${PORT} (최대 ${MAX_PLAYERS}명/방)`));
}

module.exports = { server };
