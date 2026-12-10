'use strict';
// 서버 권위(server-authoritative) 2D 물리 시뮬레이션.
// 모든 단위는 px, 시간 단위는 초. 60Hz 고정 스텝.
const { LEVELS } = require('./levels');

const T = 32;
const DT = 1 / 60;
const PW = 24;
const PH = 30;

const K = {
  RUN: 230,
  ACC_G: 2600,
  ACC_A: 1500,
  FRIC_G: 3200,
  FRIC_A: 400,
  GRAV: 1800,
  MAXFALL: 900,
  JUMP: 660,
  COYOTE: 0.09,
  BUFFER: 0.1,
  PUSH_SLOW: 0.55, // 상자를 밀 때 속도 배율
  CHAIN_TOL: 6, // 줄지어 미는 사람들 사이 허용 간격(px)
};

const overlap = (a, b) =>
  a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const r1 = (v) => Math.round(v * 10) / 10;
const approach = (v, target, amt) =>
  v < target ? Math.min(v + amt, target) : Math.max(v - amt, target);

class Game {
  constructor(levelIndex = 0) {
    this.players = new Map();
    this.events = [];
    this.serial = 0;
    this.load(levelIndex);
  }

  // ---------------------------------------------------------------- 레벨 로드
  load(index) {
    this.levelIndex = index;
    const def = LEVELS[index];
    const rows = def.rows;
    this.H = rows.length;
    this.W = rows[0].length;
    this.solid = new Uint8Array(this.W * this.H);
    this.gateMask = new Uint8Array(this.W * this.H);
    this.spikes = [];
    this.buttons = [];
    this.gates = [];
    this.crates = [];
    this.spawns = [];
    this.key = null;
    this.door = null;

    for (let r = 0; r < this.H; r++) {
      for (let c = 0; c < this.W; c++) {
        const ch = rows[r][c];
        const i = r * this.W + c;
        if (ch === '#') this.solid[i] = 1;
        else if (ch === '^') this.spikes.push({ x: c * T + 5, y: r * T + 16, w: T - 10, h: T - 16 });
        else if (ch === 'S') this.spawns.push({ x: c * T + (T - PW) / 2, y: (r + 1) * T - PH });
        else if (ch === 'K') {
          const ox = c * T + 9, oy = r * T + 9;
          this.key = { x: ox, y: oy, w: 14, h: 14, vx: 0, vy: 0, holder: null, cd: 0, gone: false, ox, oy };
        } else if (ch === 'E') this.door = { x: c * T, y: (r - 1) * T, w: T, h: 2 * T, unlocked: true };
        else if (ch === 'C' || ch === 'H') {
          this.crates.push({
            type: 'c', x: c * T, y: r * T, w: T, h: T, vy: 0, vx: 0,
            need: ch === 'H' ? 2 : 1, ox: c * T, oy: r * T, pushOK: [false, false], ground: false,
          });
        } else if (ch >= '1' && ch <= '4') {
          this.buttons.push({ x: c * T + 2, y: r * T + 24, w: T - 4, h: 8, ch: ch.charCodeAt(0) - 49, on: false });
        } else if (ch >= 'a' && ch <= 'd') {
          this.gates.push({ c, r, ch: ch.charCodeAt(0) - 97, open: false });
          this.gateMask[i] = 1;
        }
      }
    }
    if (this.door && this.key) this.door.unlocked = false;
    if (!this.spawns.length) this.spawns.push({ x: 64, y: 64 });

    this.state = 'play';
    this.clearT = 0;
    this.tick = 0;
    this.votes = new Set();
    this.doorHold = 0;
    this.doorCount = 0;
    this.bodies = [...this.crates];
    for (const p of this.players.values()) this.spawnPlayer(p);
  }

  // ---------------------------------------------------------------- 플레이어
  addPlayer(id, color) {
    const p = {
      type: 'p', id, color, slot: this.players.size,
      x: 0, y: 0, w: PW, h: PH, vx: 0, vy: 0, face: 1,
      alive: true, deadT: 0, ground: false, coyote: 0, buffer: 0, canCut: false,
      jPrev: false, dPrev: false, dirIn: 0, pushing: false,
      inp: { l: 0, r: 0, j: 0, d: 0 },
    };
    this.players.set(id, p);
    this.spawnPlayer(p);
    return p;
  }

  removePlayer(id) {
    const k = this.key;
    if (k && k.holder === id) this.resetKey();
    this.players.delete(id);
    this.votes.delete(id);
    this.bodies = this.bodies.filter((b) => b.id !== id);
    this.checkVotes();
  }

  setInput(id, inp) {
    const p = this.players.get(id);
    if (!p) return;
    p.inp.l = inp.l ? 1 : 0;
    p.inp.r = inp.r ? 1 : 0;
    p.inp.j = inp.j ? 1 : 0;
    p.inp.d = inp.d ? 1 : 0;
  }

  toggleVote(id) {
    if (!this.players.has(id)) return;
    if (this.votes.has(id)) this.votes.delete(id);
    else this.votes.add(id);
    this.checkVotes();
  }

  checkVotes() {
    if (this.players.size > 0 && this.votes.size >= this.players.size) {
      this.events.push({ e: 'restart' });
      this.load(this.levelIndex);
    }
  }

  spawnPlayer(p) {
    const s = this.spawns[p.slot % this.spawns.length];
    p.x = s.x; p.y = s.y; p.vx = 0; p.vy = 0;
    p.alive = true; p.deadT = 0; p.ground = false;
    p.coyote = 0; p.buffer = 0; p.canCut = false;
    const others = () => [...this.crates, ...[...this.players.values()].filter((o) => o !== p && o.alive)];
    let guard = 0;
    while (guard++ < 8 && others().some((o) => overlap(p, o))) p.y -= PH + 2;
    this.bodies = this.bodies.filter((b) => b !== p);
    this.bodies.push(p);
  }

  kill(p, why) {
    if (!p.alive) return;
    p.alive = false;
    p.deadT = 1.2;
    p.vx = p.vy = 0;
    this.events.push({ e: 'death', id: p.id, x: r1(p.x + p.w / 2), y: r1(p.y + p.h / 2), why });
    if (this.key && this.key.holder === p.id) this.resetKey();
    this.bodies = this.bodies.filter((b) => b !== p);
  }

  resetKey() {
    const k = this.key;
    if (!k) return;
    k.holder = null; k.x = k.ox; k.y = k.oy; k.vx = k.vy = 0; k.cd = 0.5;
  }

  // ---------------------------------------------------------------- 타일 충돌
  solidAt(c, r) {
    if (c < 0 || c >= this.W || r < 0) return true;
    if (r >= this.H) return false;
    const i = r * this.W + c;
    return this.solid[i] === 1 || this.gateMask[i] === 1;
  }

  tileRange(b) {
    return [
      Math.floor(b.x / T), Math.floor((b.x + b.w - 1e-6) / T),
      Math.floor(b.y / T), Math.floor((b.y + b.h - 1e-6) / T),
    ];
  }

  resolveTilesX(b, dir) {
    let hit = false;
    const [c0, c1, r0, r1_] = this.tileRange(b);
    for (let r = r0; r <= r1_; r++) {
      for (let c = c0; c <= c1; c++) {
        if (!this.solidAt(c, r)) continue;
        hit = true;
        if (dir > 0) b.x = Math.min(b.x, c * T - b.w);
        else b.x = Math.max(b.x, (c + 1) * T);
      }
    }
    return hit;
  }

  resolveTilesY(b, dir) {
    let hit = false;
    const [c0, c1, r0, r1_] = this.tileRange(b);
    for (let r = r0; r <= r1_; r++) {
      for (let c = c0; c <= c1; c++) {
        if (!this.solidAt(c, r)) continue;
        hit = true;
        if (dir > 0) b.y = Math.min(b.y, r * T - b.h);
        else b.y = Math.max(b.y, (r + 1) * T);
      }
    }
    return hit;
  }

  // ---------------------------------------------------------------- 물체 이동
  canPush(b, o, dir) {
    if (o.type === 'p') return true; // 플레이어는 서로, 그리고 상자에도 밀림
    if (o.type === 'c') return b.type === 'p' && o.pushOK[dir > 0 ? 1 : 0];
    return false;
  }

  ridersOf(b) {
    const out = [];
    for (const o of this.bodies) {
      if (o === b || o.vy < 0) continue;
      if (Math.abs(o.y + o.h - b.y) <= 0.5 && o.x < b.x + b.w && o.x + o.w > b.x) out.push(o);
    }
    return out;
  }

  moveX(b, dx, depth = 0) {
    if (!dx) return;
    const dir = dx > 0 ? 1 : -1;
    const riders = depth < 4 ? this.ridersOf(b) : [];
    const startX = b.x;
    b.x += dx;
    let blocked = this.resolveTilesX(b, dir);
    for (const o of this.bodies) {
      if (o === b || !overlap(b, o)) continue;
      // 이동 방향 '앞'에 있는 물체만 대상 (뒤에서 밀고 있는 사람은 제외)
      const ahead = dir > 0 ? o.x + o.w / 2 > b.x + b.w / 2 : o.x + o.w / 2 < b.x + b.w / 2;
      if (!ahead) continue;
      if (depth < 4 && this.canPush(b, o, dir)) {
        const amt = dir > 0 ? b.x + b.w - o.x : o.x + o.w - b.x;
        this.moveX(o, dir * amt, depth + 1);
      }
      if (overlap(b, o)) {
        b.x = dir > 0 ? o.x - b.w : o.x + o.w;
        blocked = true;
      }
    }
    if (blocked) b.vx = 0;
    const actual = b.x - startX;
    if (actual) for (const r of riders) this.moveX(r, actual, depth + 1);
  }

  moveY(b, dy) {
    if (!dy) return;
    const dir = dy > 0 ? 1 : -1;
    b.y += dy;
    let hit = this.resolveTilesY(b, dir);
    for (const o of this.bodies) {
      if (o === b || !overlap(b, o)) continue;
      const ahead = dir > 0 ? o.y + o.h / 2 > b.y + b.h / 2 : o.y + o.h / 2 < b.y + b.h / 2;
      if (!ahead) continue;
      b.y = dir > 0 ? o.y - b.h : o.y + o.h;
      hit = true;
    }
    if (hit) b.vy = 0;
  }

  probe(b) {
    const t = { x: b.x, y: b.y + 1, w: b.w, h: b.h };
    const [c0, c1, r0, r1_] = this.tileRange(t);
    for (let r = r0; r <= r1_; r++) for (let c = c0; c <= c1; c++) if (this.solidAt(c, r)) return true;
    for (const o of this.bodies) if (o !== b && overlap(t, o)) return true;
    return false;
  }

  // ---------------------------------------------------------------- 월드 갱신
  updateWorld() {
    const on = [false, false, false, false];
    for (const btn of this.buttons) {
      const was = btn.on;
      btn.on = this.bodies.some(
        (b) => b.x < btn.x + btn.w && b.x + b.w > btn.x && b.y < btn.y + btn.h && b.y + b.h + 1 > btn.y
      );
      if (btn.on !== was) this.events.push({ e: 'btn', on: btn.on ? 1 : 0 });
      if (btn.on) on[btn.ch] = true;
    }
    for (const g of this.gates) {
      let want = on[g.ch];
      if (!want && g.open) {
        const rect = { x: g.c * T, y: g.r * T, w: T, h: T };
        if (this.bodies.some((b) => overlap(b, rect))) want = true; // 끼임 방지
      }
      g.open = want;
      this.gateMask[g.r * this.W + g.c] = want ? 0 : 1;
    }
  }

  // 상자를 밀 수 있는지(필요 인원 충족) 계산. 줄지어 미는 사람도 센다.
  computePush() {
    const alive = [...this.players.values()].filter((p) => p.alive);
    for (const p of alive) p.pushing = false;
    const vOverlap = (a, b) => a.y < b.y + b.h - 4 && a.y + a.h > b.y + 4;
    const tol = K.CHAIN_TOL;
    for (const c of this.crates) {
      c.pushOK = [false, false];
      for (const d of [-1, 1]) {
        const visited = new Set();
        const chain = [];
        const collect = (front) => {
          for (const q of alive) {
            if (visited.has(q) || (d > 0 ? !q.inp.r : !q.inp.l)) continue;
            if (d > 0 ? q.inp.l : q.inp.r) continue;
            const gap = d > 0 ? front.x - (q.x + q.w) : q.x - (front.x + front.w);
            if (Math.abs(gap) <= tol && vOverlap(q, front)) {
              visited.add(q);
              chain.push(q);
              collect(q);
            }
          }
        };
        collect(c);
        if (chain.length >= c.need) {
          c.pushOK[d > 0 ? 1 : 0] = true;
          for (const q of chain) q.pushing = true;
        }
      }
    }
  }

  // ---------------------------------------------------------------- 조작
  control(p) {
    const inp = p.inp;
    const dir = (inp.r ? 1 : 0) - (inp.l ? 1 : 0);
    p.dirIn = dir;
    if (dir) p.face = dir;
    const max = K.RUN * (p.pushing ? K.PUSH_SLOW : 1);
    const acc = p.ground ? K.ACC_G : K.ACC_A;
    if (dir) {
      const boost = Math.sign(p.vx) === -dir ? 1.8 : 1;
      p.vx = approach(p.vx, dir * max, acc * boost * DT);
    } else {
      p.vx = approach(p.vx, 0, (p.ground ? K.FRIC_G : K.FRIC_A) * DT);
    }

    if (inp.j && !p.jPrev) p.buffer = K.BUFFER;
    p.buffer -= DT;
    p.coyote = p.ground ? K.COYOTE : p.coyote - DT;
    if (p.buffer > 0 && p.coyote > 0) {
      p.vy = -K.JUMP;
      p.buffer = 0;
      p.coyote = 0;
      p.canCut = true;
      this.events.push({ e: 'jump', x: r1(p.x + p.w / 2), y: r1(p.y + p.h) });
    }
    if (!inp.j && p.canCut && p.vy < -K.JUMP * 0.4) p.vy = -K.JUMP * 0.4;
    if (p.vy >= 0) p.canCut = false;
    p.jPrev = !!inp.j;

    p.dropEdge = !!inp.d && !p.dPrev;
    p.dPrev = !!inp.d;

    p.vy = Math.min(p.vy + K.GRAV * DT, K.MAXFALL);
  }

  // ---------------------------------------------------------------- 열쇠
  updateKey() {
    const k = this.key;
    if (!k || k.gone) return;
    if (k.holder != null) {
      const h = this.players.get(k.holder);
      if (!h || !h.alive) this.resetKey();
      else {
        k.x += (h.x + h.w / 2 - k.w / 2 - k.x) * 0.4;
        k.y += (h.y - k.h - 4 - k.y) * 0.4;
        k.vx = k.vy = 0;
        if (h.dropEdge) {
          k.holder = null;
          k.cd = 0.45;
          k.vx = h.face * 300 + h.vx * 0.5;
          k.vy = -320;
        }
      }
    }
    if (k.holder == null) {
      k.cd = Math.max(0, k.cd - DT);
      k.vy = Math.min(k.vy + K.GRAV * 0.8 * DT, 700);
      k.x += k.vx * DT;
      if (this.resolveTilesX(k, k.vx >= 0 ? 1 : -1)) k.vx = -k.vx * 0.3;
      k.y += k.vy * DT;
      if (this.resolveTilesY(k, k.vy >= 0 ? 1 : -1)) {
        if (k.vy > 0) k.vx *= 0.7;
        k.vy = 0;
      }
      if (k.y > this.H * T + 60) this.resetKey();
      if (k.cd <= 0) {
        for (const p of this.players.values()) {
          if (p.alive && overlap(k, p)) {
            k.holder = p.id;
            this.events.push({ e: 'key' });
            break;
          }
        }
      }
    }
    if (this.door && !this.door.unlocked && overlap(k, this.door)) {
      this.door.unlocked = true;
      k.gone = true;
      k.holder = null;
      this.events.push({ e: 'unlock' });
    }
  }

  // ---------------------------------------------------------------- 한 스텝
  step() {
    this.serial++;
    if (this.state === 'cleared') {
      this.clearT -= DT;
      return;
    }
    this.tick++;
    const all = [...this.players.values()];
    for (const p of all) {
      if (!p.alive) {
        p.deadT -= DT;
        if (p.deadT <= 0) this.spawnPlayer(p);
      }
    }
    const alive = all.filter((p) => p.alive);
    this.updateWorld();
    this.computePush();
    for (const p of alive) this.control(p);

    // 가로 이동: 진행 방향 앞쪽 사람부터 처리해야 줄지어 밀 때 안정적
    const right = alive.filter((p) => p.dirIn > 0).sort((a, b) => b.x - a.x);
    const left = alive.filter((p) => p.dirIn < 0).sort((a, b) => a.x - b.x);
    const idle = alive.filter((p) => p.dirIn === 0);
    for (const p of [...right, ...left, ...idle]) this.moveX(p, p.vx * DT);

    // 세로 이동: 아래에 있는 물체부터
    for (const c of this.crates) c.vy = Math.min(c.vy + K.GRAV * DT, K.MAXFALL);
    const order = [...this.bodies].sort((a, b) => b.y + b.h - (a.y + a.h));
    for (const b of order) this.moveY(b, b.vy * DT);
    for (const b of this.bodies) b.ground = this.probe(b);

    // 위험 요소
    for (const p of alive) {
      if (!p.alive) continue;
      if (this.spikes.some((s) => overlap(p, s))) this.kill(p, 'spike');
      else if (p.y > this.H * T + 80) this.kill(p, 'fall');
    }
    for (const c of this.crates) {
      if (c.y > this.H * T + 80) { c.x = c.ox; c.y = c.oy; c.vy = 0; }
    }

    this.updateKey();
    this.checkDoor();
  }

  checkDoor() {
    const d = this.door;
    if (!d) return;
    // 판정 구역은 문보다 넓고 위로도 확장: 4명이 나란히 서거나 서로 머리 위에 올라서도 전원이 들어갈 수 있어야 한다.
    const zx = d.x - 24, zw = d.w + 48, zy = d.y - 36, zh = d.h + 36;
    let count = 0;
    for (const p of this.players.values()) {
      const cx = p.x + p.w / 2, cy = p.y + p.h / 2;
      if (p.alive && cx > zx && cx < zx + zw && cy > zy && cy < zy + zh) count++;
    }
    this.doorCount = count;
    if (d.unlocked && this.players.size > 0 && count === this.players.size) this.doorHold += DT;
    else this.doorHold = 0;
    if (this.doorHold >= 0.5) {
      this.state = 'cleared';
      this.clearT = 2.4;
      this.events.push({ e: 'clear' });
    }
  }

  // ---------------------------------------------------------------- 스냅샷
  snapshot() {
    const ps = [];
    for (const p of this.players.values()) {
      ps.push([
        p.id, r1(p.x), r1(p.y), p.face,
        (p.alive ? 1 : 0) | (p.ground ? 2 : 0) | (Math.abs(p.vx) > 20 ? 4 : 0) |
          (p.pushing ? 8 : 0) | (this.votes.has(p.id) ? 16 : 0),
      ]);
    }
    const k = this.key;
    return {
      t: 's',
      n: this.serial,
      p: ps,
      c: this.crates.map((c) => [r1(c.x), r1(c.y)]),
      k: k ? [r1(k.x), r1(k.y), k.holder == null ? 0 : k.holder, k.gone ? 1 : 0] : null,
      g: this.gates.map((g) => (g.open ? 1 : 0)),
      b: this.buttons.map((b) => (b.on ? 1 : 0)),
      d: this.door ? [this.door.unlocked ? 1 : 0, this.doorCount, this.players.size] : null,
      st: this.state === 'cleared' ? 1 : 0,
    };
  }
}

module.exports = { Game, T, DT, PW, PH, K, LEVELS };
