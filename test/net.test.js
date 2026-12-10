'use strict';
// 실제 서버를 띄우고 WebSocket 클라이언트 2~5명으로 접속해 보는 테스트: node test/net.test.js
const assert = require('assert');
const { server } = require('../server');

let failed = 0;
const results = [];
async function test(name, fn) {
  try { await fn(); console.log('  ok  ', name); }
  catch (e) { failed++; console.log('  FAIL', name, '\n      ', e.message); }
}

function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const c = { ws, msgs: [], snaps: 0, last: null, id: 0 };
  const waiters = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.t === 's') { c.snaps++; c.last = m; }
    else c.msgs.push(m);
    if (m.t === 'hello') c.id = m.id;
    for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.res(m); }
  };
  c.send = (o) => ws.send(JSON.stringify(o));
  c.wait = (pred, ms = 3000) => new Promise((res, rej) => {
    const old = c.msgs.find(pred);
    if (old) return res(old);
    const w = { pred, res };
    waiters.push(w);
    setTimeout(() => rej(new Error('timeout waiting for message')), ms);
  });
  c.ready = new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });
  return c;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  console.log('네트워크 (포트', port + ')');

  await test('/healthz 와 index 서빙', async () => {
    const h = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.strictEqual(await h.text(), 'ok');
    const i = await fetch(`http://127.0.0.1:${port}/`);
    assert.strictEqual(i.status, 200);
    const bad = await fetch(`http://127.0.0.1:${port}/..%2fserver.js`);
    assert.ok(bad.status === 403 || bad.status === 404, '경로 이탈 허용됨 ' + bad.status);
  });

  let code;
  const A = client(port), B = client(port), C = client(port), D = client(port), E = client(port);
  await Promise.all([A.ready, B.ready, C.ready, D.ready, E.ready]);

  await test('방 생성 -> 참가 -> 인원 목록', async () => {
    A.send({ t: 'create', name: '철수' });
    const r = await A.wait((m) => m.t === 'room');
    code = r.code;
    assert.match(code, /^[A-Z]{4}$/);
    assert.strictEqual(r.host, A.id);
    B.send({ t: 'join', name: '영희', code: code.toLowerCase() });
    const r2 = await A.wait((m) => m.t === 'room' && m.players.length === 2);
    assert.deepStrictEqual(r2.players.map((p) => p.name), ['철수', '영희']);
    assert.notStrictEqual(r2.players[0].color, r2.players[1].color);
  });

  await test('없는 방 / 꽉 찬 방 거절', async () => {
    E.send({ t: 'join', name: 'x', code: 'ZZZZ' });
    const e1 = await E.wait((m) => m.t === 'err');
    assert.match(e1.msg, /찾을 수 없/);
    C.send({ t: 'join', name: '민수', code });
    D.send({ t: 'join', name: '지수', code });
    await A.wait((m) => m.t === 'room' && m.players.length === 4);
    E.send({ t: 'join', name: '다섯째', code });
    const e2 = await E.wait((m) => m.t === 'err' && /가득/.test(m.msg));
    assert.ok(e2);
  });

  await test('방장만 시작 가능, 시작하면 레벨/스냅샷 수신', async () => {
    B.send({ t: 'start', level: 0 });
    await sleep(150);
    assert.strictEqual(A.msgs.filter((m) => m.t === 'level').length, 0, '방장이 아닌데 시작됨');
    A.send({ t: 'start', level: 0 });
    const lv = await B.wait((m) => m.t === 'level');
    assert.strictEqual(lv.rows.length, 17);
    assert.strictEqual(lv.rows[0].length, 30);
    await sleep(500);
    assert.ok(B.snaps >= 10, `스냅샷이 너무 적음: ${B.snaps}`);
    assert.strictEqual(B.last.p.length, 4);
  });

  await test('입력이 반영되어 캐릭터가 움직인다', async () => {
    const find = (c, id) => c.last.p.find((p) => p[0] === id);
    const x0 = find(B, A.id)[1];
    A.send({ t: 'input', l: 0, r: 1, j: 0, d: 0 });
    await sleep(600);
    A.send({ t: 'input', l: 0, r: 0, j: 0, d: 0 });
    const x1 = find(B, A.id)[1];
    assert.ok(x1 > x0 + 40, `x0=${x0} x1=${x1}`);
  });

  await test('스냅샷 주기 ~30Hz', async () => {
    const s0 = A.snaps;
    await sleep(1000);
    const hz = A.snaps - s0;
    console.log('       초당 스냅샷', hz);
    assert.ok(hz >= 24 && hz <= 36, 'hz=' + hz);
  });

  await test('ping/pong', async () => {
    A.send({ t: 'ping', ts: 123 });
    const p = await A.wait((m) => m.t === 'pong' && m.ts === 123);
    assert.ok(p);
  });

  await test('재시작 투표 (전원 동의 시 리셋)', async () => {
    for (const c of [A, B, C, D]) c.send({ t: 'restart' });
    const ev = await A.wait((m) => m.t === 'ev' && m.e.some((x) => x.e === 'restart'));
    assert.ok(ev);
  });

  await test('나가면 목록에서 제거, 방장 위임', async () => {
    A.ws.close();
    const r = await B.wait((m) => m.t === 'room' && m.players.length === 3 && m.host !== A.id);
    assert.strictEqual(r.host, B.id);
  });

  await test('깨진 JSON / 큰 메시지에도 서버가 죽지 않는다', async () => {
    B.ws.send('not json');
    B.ws.send('{"t":"input"}');
    B.ws.send('null');
    B.ws.send('x'.repeat(20000)); // MAX_FRAME 초과 -> 연결 종료
    await sleep(200);
    const h = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.strictEqual(await h.text(), 'ok');
  });

  for (const c of [A, B, C, D, E]) try { c.ws.close(); } catch {}
  await sleep(100);
  console.log(failed ? `\n${failed}개 실패` : '\n전부 통과');
  server.close();
  process.exit(failed ? 1 : 0);
})();
