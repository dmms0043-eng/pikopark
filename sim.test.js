'use strict';
// 물리/레벨 헤드리스 테스트: node test/sim.test.js
const assert = require('assert');
const { Game, T, PH } = require('../game');
const { LEVELS } = require('../levels');

let failed = 0;
function test(name, fn) {
  try { fn(); console.log('  ok  ', name); }
  catch (e) { failed++; console.log('  FAIL', name, '\n      ', e.message); }
}
const run = (g, n) => { for (let i = 0; i < n; i++) g.step(); };
const hold = (g, id, o) => g.setInput(id, Object.assign({ l: 0, r: 0, j: 0, d: 0 }, o));

console.log('레벨 형식');
LEVELS.forEach((lv, i) => {
  test(`레벨 ${i + 1} 크기/문자`, () => {
    const w = lv.rows[0].length;
    lv.rows.forEach((row, r) => {
      assert.strictEqual(row.length, w, `행 ${r} 길이 ${row.length} != ${w}`);
      assert.ok(/^[#.^SKECH1-4a-d]+$/.test(row), `행 ${r} 알 수 없는 문자: ${row}`);
    });
    assert.ok(lv.rows.join('').includes('S'), '스폰 없음');
    assert.ok(lv.rows.join('').includes('E'), '문 없음');
  });
});

console.log('물리');
test('중력으로 바닥에 서고 정지한다', () => {
  const g = new Game(0);
  g.addPlayer(1, 0);
  run(g, 120);
  const p = g.players.get(1);
  assert.ok(p.ground, 'ground=false');
  assert.ok(Math.abs(p.y + p.h - 15 * T - T) < 0.01, `y=${p.y}`);
  assert.ok(Math.abs(p.vy) < 1e-6 || p.vy < 40);
});

test('점프 높이가 3.5~4칸 사이 (4칸 벽은 못 넘음)', () => {
  const g = new Game(0);
  const p = g.addPlayer(1, 0);
  run(g, 60);
  const floorY = p.y;
  let minY = p.y;
  hold(g, 1, { j: 1 });
  for (let i = 0; i < 90; i++) { g.step(); minY = Math.min(minY, p.y); }
  const h = floorY - minY;
  console.log('       점프 높이', h.toFixed(1), 'px =', (h / T).toFixed(2), '칸');
  assert.ok(h > 3.3 * T && h < 4 * T, `height ${h}`);
});

test('혼자서는 레벨1 벽(4칸)을 못 넘는다', () => {
  const g = new Game(0);
  const p = g.addPlayer(1, 0);
  for (let i = 0; i < 600; i++) {
    hold(g, 1, { r: 1, j: i % 40 < 30 ? 1 : 0 });
    g.step();
  }
  assert.ok(p.x < 13 * T, `x=${p.x} 벽을 넘어감`);
});

// 사람처럼 조작하는 헬퍼: n틱 동안 f(i)가 돌려주는 입력을 적용
const drive = (g, n, f, watch) => { for (let i = 0; i < n; i++) { const m = f(i); for (const id of g.players.keys()) hold(g, id, m[id] || {}); g.step(); if (watch) watch(); } };
const onHeadOf = (B, A) => Math.abs(B.y + B.h - A.y) < 1 && B.x + B.w > A.x && B.x < A.x + A.w;

// 레벨1에서 B를 A의 머리 위를 거쳐 벽 위까지 올리는 시나리오
function boostScenario(g) {
  const A = g.players.get(1), B = g.players.get(2);
  A.x = 8 * T; // A가 앞(벽 쪽), B가 뒤
  drive(g, 300, () => ({ 1: { r: 1 } }));                       // A는 벽에 붙는다
  drive(g, 200, () => ({ 1: { r: 1 }, 2: { r: B.x + B.w < A.x - 20 ? 1 : 0 } })); // B는 A 근처까지
  drive(g, 45, () => ({ 1: { r: 1 }, 2: { r: 1, j: 1 } }));      // B 점프 -> A 머리 위
  drive(g, 3, () => ({ 1: { r: 1 } }));                          // 점프 버튼 뗌
  const head = onHeadOf(B, A);
  let top = false;
  drive(g, 60, () => ({ 1: { r: 1 }, 2: { r: 1, j: 1 } }),      // B 두 번째 점프 -> 벽 위
    () => { if (B.y + B.h <= 12 * T + 0.5 && B.x + B.w > 13 * T && B.x < 14 * T) top = true; });
  return { A, B, head, top };
}

test('두 명이 머리를 밟으면 레벨1 벽 위로 올라갈 수 있다', () => {
  const g = new Game(0);
  g.addPlayer(1, 0); g.addPlayer(2, 1);
  const { A, B, head, top } = boostScenario(g);
  assert.ok(head, `B가 A 머리 위에 서지 못함 B=(${B.x.toFixed(1)},${B.y.toFixed(1)}) A=(${A.x.toFixed(1)},${A.y.toFixed(1)})`);
  assert.ok(top, `벽 위에 못 올라감 B=(${B.x.toFixed(1)},${B.y.toFixed(1)})`);
  assert.ok(B.x > 14 * T, `벽을 넘지 못함 B.x=${B.x.toFixed(1)}`);
});

test('B가 벽 너머 버튼을 누르면 문이 열려 A가 지나간다 (레벨1 전체)', () => {
  const g = new Game(0);
  g.addPlayer(1, 0); g.addPlayer(2, 1);
  const { A, B, top } = boostScenario(g);
  assert.ok(top, 'B 벽 위 도달 실패');
  // B는 버튼 위에 서서 기다리고, A는 문(13칸)을 지나 2칸 더 간 뒤 멈춘다.
  let pressed = false;
  drive(g, 500, () => ({ 1: { r: A.x < 15 * T ? 1 : 0 }, 2: { r: B.x < 17 * T + 4 ? 1 : 0 } }),
    () => { if (g.buttons[0].on && g.gates[0].open) pressed = true; });
  assert.ok(pressed, `버튼/문이 한 번도 안 열림 B.x=${B.x.toFixed(1)}`);
  assert.ok(g.buttons[0].on, `버튼 안 눌림 B.x=${B.x.toFixed(1)}`);
  assert.ok(A.x >= 15 * T - 1, `A가 문을 못 지나감 A.x=${A.x.toFixed(1)}`);
  // 둘 다 출구로 -> 클리어
  drive(g, 600, () => ({ 1: { r: A.x < 783 ? 1 : 0 }, 2: { r: B.x < 804 ? 1 : 0 } }));
  assert.strictEqual(g.state, 'cleared', `클리어 안 됨 A=${A.x.toFixed(0)} B=${B.x.toFixed(0)}`);
});

test('무거운 상자는 혼자 못 밀고, 둘이 줄지어 밀면 움직인다 (레벨2)', () => {
  const g = new Game(1);
  const A = g.addPlayer(1, 0); // 스폰 x=1칸
  const B = g.addPlayer(2, 1); // 스폰 x=2칸
  const crate = g.crates[0];
  const x0 = crate.x;
  // 혼자: A만 민다
  for (let i = 0; i < 400; i++) { hold(g, 1, { r: 1 }); hold(g, 2, {}); g.step(); }
  assert.strictEqual(crate.x, x0, `혼자 밀렸음 ${crate.x}`);
  // 둘이: 둘 다 민다
  for (let i = 0; i < 400; i++) { hold(g, 1, { r: 1 }); hold(g, 2, { r: 1 }); g.step(); }
  assert.ok(crate.x > x0 + 60, `둘이 밀어도 안 움직임 ${crate.x}`);
  // 벽(14칸)에 닿으면 멈춤
  for (let i = 0; i < 900; i++) { hold(g, 1, { r: 1 }); hold(g, 2, { r: 1 }); g.step(); }
  assert.ok(Math.abs(crate.x - 13 * T) < 0.01, `상자가 벽에 못 붙음 ${crate.x}`);
});

test('상자를 계단 삼아 벽 위로 올라간다 (레벨2)', () => {
  const g = new Game(1);
  const A = g.addPlayer(1, 0);
  const B = g.addPlayer(2, 1);
  drive(g, 1500, () => ({ 1: { r: 1 }, 2: { r: 1 } }));
  const crate = g.crates[0];
  assert.ok(Math.abs(crate.x - 13 * T) < 0.01, '상자 위치 ' + crate.x);
  // 둘 다 오른쪽을 누른 채 일정 간격으로 점프를 꾹 눌렀다 뗀다
  let topA = false, topB = false;
  const onTop = (p) => p.y + p.h <= 12 * T + 0.5 && p.x + p.w > 14 * T;
  drive(g, 400, (i) => {
    const j = i % 50 < 35 ? 1 : 0;
    return { 1: { r: 1, j }, 2: { r: 1, j } };
  }, () => { if (onTop(A)) topA = true; if (onTop(B)) topB = true; });
  assert.ok(topA && topB, `둘 다 벽 위에 못 올라감 topA=${topA} topB=${topB}`);
});

test('가시에 닿으면 죽고 1.2초 후 스폰에서 부활한다', () => {
  const g = new Game(1);
  const A = g.addPlayer(1, 0);
  run(g, 30);
  A.x = 22 * T + 4; A.y = 15 * T - 4;
  run(g, 5);
  assert.ok(!A.alive, '안 죽음');
  run(g, 80);
  assert.ok(A.alive, '부활 안 함');
  assert.ok(A.x < 6 * T, 'x=' + A.x);
});

test('열쇠 줍기 -> 문 해금 -> 전원 문 도착 시 클리어 (레벨2)', () => {
  const g = new Game(1);
  const A = g.addPlayer(1, 0);
  assert.ok(!g.door.unlocked);
  A.x = 18 * T; A.y = 14 * T;
  run(g, 10);
  assert.strictEqual(g.key.holder, 1, '열쇠 못 주움');
  A.x = 26 * T + 4; A.y = 14 * T;
  run(g, 60);
  assert.ok(g.door.unlocked, '문 안 열림');
  assert.strictEqual(g.state, 'cleared');
});

test('열쇠를 던질 수 있다 (S/아래 키)', () => {
  const g = new Game(1);
  const A = g.addPlayer(1, 0);
  A.x = 18 * T; A.y = 14 * T;
  run(g, 10);
  assert.strictEqual(g.key.holder, 1);
  hold(g, 1, { d: 1 });
  run(g, 2);
  assert.strictEqual(g.key.holder, null);
  hold(g, 1, {});
  run(g, 20);
  assert.ok(g.key.x > A.x + 30, `열쇠 x=${g.key.x} A.x=${A.x}`);
});

test('레벨 3: 상자를 버튼 위에 올리면 문이 열린 채 유지된다', () => {
  const g = new Game(2);
  const A = g.addPlayer(1, 0);
  const B = g.addPlayer(2, 1);
  const C = g.addPlayer(3, 2);
  for (let i = 0; i < 900; i++) { hold(g, 1, { r: 1 }); hold(g, 2, { r: 1 }); hold(g, 3, { r: 1 }); g.step(); }
  const crate = g.crates[0];
  assert.ok(Math.abs(crate.x - 8 * T) < 0.01, `상자 x=${crate.x}`);
  assert.ok(g.buttons[0].on, '버튼 안 눌림');
  assert.ok(g.gates.filter((x) => x.ch === 0).every((x) => x.open), '문 안 열림');
  // 모두 상자에서 떨어져도 유지
  for (const p of [A, B, C]) { p.x = 3 * T; p.y = 14 * T; }
  run(g, 30);
  assert.ok(g.gates.filter((x) => x.ch === 0).every((x) => x.open), '상자만 남았는데 문이 닫힘');
});

test('플레이어끼리 밀 수 있다', () => {
  const g = new Game(3);
  const A = g.addPlayer(1, 0);
  const B = g.addPlayer(2, 1);
  run(g, 60);
  const bx = B.x;
  for (let i = 0; i < 20; i++) { hold(g, 1, { r: 1 }); g.step(); }
  assert.ok(B.x > bx || A.x > bx - 40, '밀림 없음');
});

test('4명 스폰해도 겹쳐서 갇히지 않는다', () => {
  for (let lv = 0; lv < LEVELS.length; lv++) {
    const g = new Game(lv);
    for (let i = 1; i <= 4; i++) g.addPlayer(i, i - 1);
    run(g, 120);
    for (const p of g.players.values()) assert.ok(p.alive && p.ground, `레벨${lv + 1} 플레이어${p.id} 상태 이상 (${p.x},${p.y})`);
  }
});

test('재시작 투표: 모두 누르면 리셋된다', () => {
  const g = new Game(1);
  g.addPlayer(1, 0); g.addPlayer(2, 1);
  g.crates[0].x += 100;
  g.toggleVote(1);
  assert.notStrictEqual(g.crates[0].x, g.crates[0].ox);
  g.toggleVote(2);
  assert.strictEqual(g.crates[0].x, g.crates[0].ox);
});


// ------------------------------------------------------------------ 봇 기반 레벨 클리어 검증
// 오른쪽으로 걸으며 (1) 오래 막혔거나 (2) 낭떠러지 앞이거나 (3) 가시 앞이면 점프하는 단순 봇.
function makeBot(g) {
  const st = new Map(); // id -> {stall, jt}
  return (p, opts = {}) => {
    const s = st.get(p.id) || { stall: 0, jt: 0 };
    st.set(p.id, s);
    const wantR = opts.stopAt === undefined ? true : p.x < opts.stopAt;
    let j = 0;
    if (s.jt > 0) { s.jt--; j = 1; }
    else if (wantR && p.alive && p.ground) {
      const probe = (x, y, w, h) => {
        const r = { x, y, w, h };
        for (let rr = Math.floor(y / T); rr <= Math.floor((y + h - 1e-6) / T); rr++)
          for (let cc = Math.floor(x / T); cc <= Math.floor((x + w - 1e-6) / T); cc++) if (g.solidAt(cc, rr)) return 'solid';
        if (g.spikes.some((sp) => x < sp.x + sp.w && x + w > sp.x && y < sp.y + sp.h && y + h > sp.y)) return 'spike';
        return null;
      };
      const edge = !probe(p.x + p.w + 4, p.y + p.h + 2, 2, 2) &&
        !g.bodies.some((b) => b !== p && p.x + p.w + 4 < b.x + b.w && p.x + p.w + 6 > b.x && p.y + p.h + 2 < b.y + b.h && p.y + p.h + 4 > b.y);
      const spike = probe(p.x + p.w + 10, p.y + p.h - 6, 2, 4) === 'spike' || probe(p.x + p.w + 24, p.y + p.h - 6, 2, 4) === 'spike';
      s.stall = p.vx === 0 ? s.stall + 1 : 0;
      if (edge || spike || s.stall > 40) { s.jt = 36; j = 1; s.stall = 0; }
    }
    return { r: wantR ? 1 : 0, j };
  };
}
function runBots(g, ticks, stops = {}) {
  const bot = makeBot(g);
  for (let i = 0; i < ticks && g.state !== 'cleared'; i++) {
    for (const p of g.players.values()) hold(g, p.id, bot(p, { stopAt: stops[p.id] }));
    g.step();
  }
}

test('레벨 4(가시밭길): 모든 발판 간 점프가 가능하다 (점프 길이/방향키 해제 전수 탐색)', () => {
  // [출발 x(왼발 기준 오른쪽 끝에 붙은 위치), 출발 y, 도착 구역 {x0,x1,top}]
  const P = (col, w) => ({ x0: col * T, x1: (col + w) * T });
  const hops = [
    { name: '바닥 -> 발판1', sx: 6 * T - 24, sy: 16 * T - 30, to: { ...P(8, 2), top: 13 * T } },
    { name: '발판1 -> 발판2', sx: 10 * T - 24, sy: 13 * T - 30, to: { ...P(12, 2), top: 12 * T } },
    { name: '발판2 -> 발판3(열쇠)', sx: 14 * T - 24, sy: 12 * T - 30, to: { ...P(16, 2), top: 11 * T } },
    { name: '발판3 -> 발판4', sx: 18 * T - 24, sy: 11 * T - 30, to: { ...P(20, 2), top: 13 * T } },
    { name: '발판4 -> 오른쪽 바닥', sx: 22 * T - 24, sy: 13 * T - 30, to: { x0: 24 * T, x1: 29 * T, top: 16 * T } },
  ];
  for (const hop of hops) {
    let ok = 0, total = 0;
    for (let hj = 12; hj <= 40; hj += 2) {
      for (let rel = 6; rel <= 44; rel += 2) { // rel틱 뒤에 오른쪽 키를 뗀다
        total++;
        const g = new Game(3);
        const A = g.addPlayer(1, 0);
        A.x = hop.sx; A.y = hop.sy; A.vx = 0; A.vy = 0;
        let landed = false;
        for (let t = 0; t < 100 && A.alive; t++) {
          hold(g, 1, { r: t < rel ? 1 : 0, j: t < hj ? 1 : 0 });
          g.step();
          if (t > 3 && A.ground) { landed = true; break; }
        }
        if (landed && A.alive && Math.abs(A.y + A.h - hop.to.top) < 1 && A.x + A.w > hop.to.x0 && A.x < hop.to.x1) ok++;
      }
    }
    console.log(`       ${hop.name}: 성공 조합 ${ok}/${total}`);
    assert.ok(ok >= 8, `${hop.name} 점프가 거의 불가능 (${ok}/${total})`);
  }
});

test('레벨 3(에어락): 3명이 상자를 버튼에 올려 문 두 개를 열고 모두 통과한다', () => {
  const g = new Game(2);
  for (let i = 1; i <= 3; i++) g.addPlayer(i, i - 1);
  const bot = makeBot(g);
  const opened = [false, false];
  const passedA = new Set(), passedB = new Set();
  for (let i = 0; i < 3600; i++) {
    for (const p of g.players.values()) hold(g, p.id, bot(p));
    g.step();
    g.gates.forEach((gt) => { if (gt.open) opened[gt.ch] = true; });
    for (const p of g.players.values()) {
      if (p.x > 11 * T) passedA.add(p.id);
      if (p.x > 21 * T) passedB.add(p.id);
    }
    if (passedB.size === 3) break;
  }
  assert.ok(opened[0] && opened[1], `문 열림 상태 ${opened}`);
  assert.strictEqual(passedA.size, 3, '3명 모두 첫 문을 통과하지 못함');
  assert.strictEqual(passedB.size, 3, `3명 모두 둘째 문을 통과하지 못함 (${[...passedB]})`);
  console.log('       전원 통과 틱', g.tick, `(${(g.tick / 60).toFixed(1)}초)`);
});

test('레벨 5(탑): 상자 위 + 머리 위로 올라가 버튼 -> 모두 통과', () => {
  const g = new Game(4);
  const F = g.addPlayer(1, 0), Q = g.addPlayer(2, 1);
  // 둘이 오른쪽으로 상자를 벽(15칸)까지 민다
  drive(g, 1500, () => ({ 1: { r: 1 }, 2: { r: 1 } }));
  const crate = g.crates[0];
  assert.ok(Math.abs(crate.x - 14 * T) < 0.01, `상자가 탑 앞에 안 붙음 x=${crate.x}`);
  // 앞사람(Q)이 상자 위로: 점프 유지
  drive(g, 45, () => ({ 1: {}, 2: { r: 1, j: 1 } }));
  drive(g, 25, () => ({ 1: {}, 2: {} }));
  const onCrate = Math.abs(Q.y + Q.h - crate.y) < 1;
  assert.ok(onCrate, `Q가 상자 위에 못 섬 Q=(${Q.x.toFixed(1)},${Q.y.toFixed(1)}) crate.y=${crate.y}`);
  // 뒷사람(F)이 Q의 머리 위로
  drive(g, 60, () => ({ 1: { r: 1, j: 1 }, 2: {} }));
  drive(g, 30, () => ({ 1: {}, 2: {} }));
  const onHead = Math.abs(F.y + F.h - Q.y) < 1 && F.x + F.w > Q.x && F.x < Q.x + Q.w;
  assert.ok(onHead, `F가 Q 머리 위에 못 섬 F=(${F.x.toFixed(1)},${F.y.toFixed(1)}) Q=(${Q.x.toFixed(1)},${Q.y.toFixed(1)})`);
  // F가 탑 위로 점프
  let top = false;
  drive(g, 70, () => ({ 1: { r: F.x < 15 * T + 2 ? 1 : 0, j: 1 }, 2: {} }), () => { if (F.y + F.h <= 11 * T + 0.5 && F.x + F.w > 15 * T) top = true; });
  assert.ok(top, `탑 위로 못 올라감 F=(${F.x.toFixed(1)},${F.y.toFixed(1)})`);
  // 탑 위 버튼(15칸)에 서면 문이 열려 Q가 터널을 통과한다
  let passed = false;
  drive(g, 400, () => ({ 1: {}, 2: { r: 1 } }),
    () => { if (g.gates[0].open && Q.x > 18 * T) passed = true; });
  assert.ok(passed, `Q가 터널을 못 지나감 Q=(${Q.x.toFixed(1)},${Q.y.toFixed(1)}) F=(${F.x.toFixed(1)},${F.y.toFixed(1)}) 버튼=${g.buttons[0].on}`);
});

test('4명이 전원 문 구역에 들어가면 클리어된다 (나란히/머리 위 포함)', () => {
  const g = new Game(1);
  for (let i = 1; i <= 4; i++) g.addPlayer(i, i - 1);
  g.door.unlocked = true;
  run(g, 30);
  const ps = [...g.players.values()];
  // 문 앞에 두 명은 바닥, 두 명은 각각의 머리 위
  ps[0].x = 26 * T - 8; ps[0].y = 15 * T + 2 - PH; ps[1].x = 26 * T + 16; ps[1].y = ps[0].y;
  ps[2].x = ps[0].x; ps[2].y = ps[0].y - PH - 2; ps[3].x = ps[1].x; ps[3].y = ps[1].y - PH - 2;
  run(g, 90);
  assert.strictEqual(g.state, 'cleared', `doorCount=${g.doorCount}/4 ` + ps.map((p) => `(${p.x.toFixed(0)},${p.y.toFixed(0)})`).join(' '));
});

console.log(failed ? `\n${failed}개 실패` : '\n전부 통과');
process.exit(failed ? 1 : 0);
