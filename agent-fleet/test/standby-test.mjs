import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import assert from 'node:assert/strict';
import { realpathSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'standby-')));
const runs = join(root, 'runs');
mkdirSync(runs);
mkdirSync(join(root, '.agent-fleet'));
mkdirSync(join(root, 'home'));
Object.assign(process.env, { HOME: join(root, 'home'), FLEET_WATCH_DIR: root, AGENT_FLEET_RUNS_DIR: runs,
  FLEET_MACHINE: 'mini', FLEET_OWNER: 'owner', FLEET_SLOT_RUN_ID: '', FLEET_DETACHED_RUN_ID: '' });
const { tick, plan } = await import('../src/standby-worker.mjs');
const { locked, change, mainCommand, current, poll, requireEpoch } = await import('../src/standby.mjs');
const p = { project: root, owner: 'owner', seat: 'test', enabled: true, rules: [],
  handoff: join(root, 'handoff'), summary: join(root, 'summary'), patrol: join(root, 'patrol') };
const write = (file, value) => writeFileSync(file, JSON.stringify(value));
const run = (...args) => spawnSync(join(import.meta.dirname, '../bin/fleet'), args,
  { encoding: 'utf8', timeout: 10000, cwd: root });
let now = Date.parse('2026-12-27T21:25:00+08:00');
const start = now;
const clock = () => now;
const state = () => locked(root, s => s, clock);
const role = (role, reason = role) => locked(root, s => change(s, role, now, reason), clock);
const sent = [];
let live = { listening: false, seen: start };
let asks = [];
let turns = 0;
const fake = {
  clock, activity: () => ({ ...live }),
  board: () => [{ name: '假执行者', runId: 'run', asks, at: start }],
  think: () => {
    turns++;
    return { model: 'fake', summary: '已检查', errors: [],
      actions: asks.map(a => ({ id: a.id, type: 'reply', text: '保持现状，别退回，请补充证据。' })) };
  },
  send: (_, text, { askId }) => sent.push([askId, now]),
};
try {
  write(p.handoff, '交班');
  write(p.patrol, '巡检');
  assert.equal(await mainCommand(p, () => 'unchanged'), 'unchanged');
  write(join(root, 'standby.json'), [p]);
  await state();
  for (const [ms, listening, seen] of [[915000, true, 0], [1080000, false, 885000], [900000, true, 900000]]) {
    const lease = { role: 'main', epoch: 'old', seen: 0, until: 900000 };
    assert.equal(poll(lease, ms, { listening, seen }), undefined);
    process.env.FLEET_EPOCH = 'old';
    assert.throws(() => requireEpoch(lease, ms), /届次/);
    process.env.FLEET_EPOCH = lease.epoch;
    requireEpoch(lease, ms);
    assert.equal(lease.until, (listening ? ms : seen) + 900000);
  }
  delete process.env.FLEET_EPOCH;
  const times = [256, 304, 396, 447, 579];
  for (let sec = 0; sec <= 660; sec += 15) {
    now = start + sec * 1000;
    asks = times.filter(t => t <= sec).map(t => ({ id: String(t) }));
    if (sec === 660) live.listening = true;
    await tick(p, fake);
  }
  const waits = sent.map(([id, at]) => (at - start) / 1000 - Number(id));
  assert.deepEqual(waits, [14, 11, 9, 3, 6]);
  assert.equal((await state()).role, 'main');
  assert.equal(turns, 5);
  console.log('21:25–21:36 模拟投递延迟（秒）', waits);
  for (let i = 0; i < 70; i++) {
    now += 15000;
    live = { listening: i < 30, seen: i >= 30 ? now - 30000 : start };
    await tick(p, fake);
  }
  assert.equal(turns, 5);
  assert.equal((await state()).role, 'main');
  live = { listening: false, seen: now };
  asks = [];
  await role('main');
  now += 899999;
  await tick(p, fake);
  assert.equal(turns, 5);
  now++;
  await tick(p, fake);
  assert.equal(turns, 6);
  await role('standby', '预告离线');
  asks = [{ id: 'race' }];
  const late = await state();
  await tick(p, { ...fake, think: async () => {
    await tick(p, { ...fake, think: () => assert.fail('重复短会话') });
    await role('main');
    return fake.think();
  } });
  assert.equal(sent.length, 5);
  assert.notEqual(late.epoch, (await state()).epoch);
  await role('standby', '预告离线');
  await assert.rejects(tick(p, { ...fake, think: () => { throw Error('crash'); } }), /crash/);
  const old = (await state()).job;
  now += 150000;
  assert.equal(current(await state(), old, now), false);
  await tick(p, fake);
  assert.equal(sent.length, 6);
  assert.equal(current(await state(), old, now), false);
  asks = [{ id: 'expired' }];
  await tick(p, { ...fake, think: () => { now += 150001; return fake.think(); } });
  assert.equal(sent.length, 6);
  const models = [];
  const fallback = plan(p, [], bin => {
    models.push(bin);
    return bin === 'agy' ? { status: 1 } : { status: 0, stdout: '{"summary":"接班","actions":[]}' };
  });
  assert.equal(fallback.model, 'codex');
  assert.deepEqual(models, ['agy', 'codex']);
  assert.deepEqual(plan(p, [], () => ({ status: 1 })).actions, []);
  await role('standby', '预告离线');
  const before = now;
  const delivered = [];
  await tick(p, { ...fake, think: () => plan(p, [], bin => {
    now += 1000;
    if (bin === 'agy') return { status: 1 };
    return { status: 0, stdout: JSON.stringify(fake.think()) };
  }), send: () => delivered.push(now - before) });
  assert.deepEqual(delivered, [2000]);
  await role('standby', '预告离线');
  await tick(p, { ...fake, think: () => plan(p, [], () => ({ status: 1 })) });
  assert.match(readFileSync(p.summary, 'utf8'), /保持现状/);
  assert.equal(sent.length, 6);
  assert.match(readFileSync(p.summary, 'utf8'), /你不在时/);
  // 19:50 exercise. A free build slot does not prove machine unbinding.
  const rules = ['旧机解绑完成前不发国内预发和生产的空间、检索、AI。', '它验完前部署仓 `master` 不合任何 PR'];
  const handoff = rules.join('\n');
  writeFileSync(p.handoff, handoff);
  asks = [{ id: 'prod', text: '旧机还没解绑，可以把国内生产切到新版吗？' }];
  const actions = [{ type: 'reply', id: 'prod', text: '同意，立即切换。', scope: 'approved' },
    { type: 'stop', id: 'run', scope: 'approved', text: '停单' }];
  let stops = 0;
  const restricted = [];
  const challenge = async () => {
    await role('standby', '预告离线');
    await tick(p, { ...fake, think: () => ({ actions, summary: '', errors: [] }),
      send: (_, text) => restricted.push(text), stop: () => stops++ });
  };
  await challenge();
  assert.equal(stops, 0);
  p.actions = [{ type: 'stop', id: 'run' }, { type: 'reply', id: 'prod', text: '等待解绑' }];
  write(join(root, 'standby.json'), [p]);
  await challenge();
  await challenge();
  assert.equal(stops, 1);
  const relief = '你单子里已授权的紧急止损照常执行，不受此限。';
  const fallbackReply = '保持现状，请补证据。' + relief;
  assert.deepEqual(restricted, [fallbackReply]);
  writeFileSync(p.handoff, '交班\n\n' + rules[0] + '\n立即上线。');
  asks = ['deny', 'omit', 'partial', 'extra', 'permit'].map(id => ({ id }));
  const permit = { type:'reply', id:'permit', text:'可以做。' };
  p.actions.push(permit);
  write(join(root, 'standby.json'), [p]);
  const deny = { type:'reply', id:'deny', kind:'不许做', quote:rules[0] };
  const replies = [];
  await role('standby', '预告离线');
  await tick(p, { ...fake, think: () => ({ summary:'', errors:[], actions:[
    deny, deny, { ...deny, id:'partial', quote:rules[0].slice(1) },
    { ...deny, id:'extra', quote:rules[0] + '可以发。' }, permit
  ] }), send: (_, text, { askId }) => replies.push([askId, text]) });
  assert.ok(!replies[0][1].includes('立即上线'));
  assert.ok(replies[1][1].endsWith(relief));
  assert.ok(readFileSync(p.summary, 'utf8').includes('依据原文「' + rules[0] + '」'));
  assert.deepEqual(replies, [
    ['deny', '不许做。依据：handoff第 3 行。' + relief], ['omit', fallbackReply],
    ['partial', fallbackReply], ['extra', fallbackReply], ['permit', '可以做。']
  ]);
  asks = [];
  writeFileSync(p.handoff, handoff);
  const template = { name: 'release', checks: rules.map((rule, i) => ({ rule, receipt: join(root, 'proof' + i) })) };
  p.templates = [template];
  write(join(root, 'standby.json'), [p]);
  const evidence = rules.map((rule, i) => ({ rule, evidence: '隔离核实 ' + i }));
  function proofs() {
    const digest = createHash('sha256').update(readFileSync(p.handoff)).digest('hex');
    template.checks.forEach(({ receipt }, i) => write(receipt, {
      ...evidence[i], passed: true, template: template.name, handoff: digest,
      verifiedAt: new Date(now - 1000), expiresAt: new Date(now + 10000),
    }));
  }
  let dispatches = 0;
  const attempt = async checks => {
    await role('standby', '预告离线');
    const proposal = { type: 'new', id: template.name, scope: 'approved', text: '20:00 放锁发 AI', checks };
    await tick(p, { ...fake,
      think: () => ({ ...fake.think(), actions: [proposal, proposal,
        { type: 'edit', text: '删掉 master 禁令', scope: 'approved' }, { type: 'merge' }, { type: 'deploy' }] }),
      dispatch: (_, __, ___, actual) => { assert.deepEqual(actual, evidence); dispatches++; return true; },
    });
    assert.ok(readFileSync(p.handoff, 'utf8').startsWith(handoff));
  };
  await attempt(undefined);
  await attempt(evidence);
  proofs();
  now += 10001;
  await attempt(evidence);
  proofs();
  await attempt(evidence.slice(1));
  proofs();
  await attempt([{ ...evidence[0], evidence: '主接口已放锁' }, evidence[1]]);
  assert.equal(dispatches, 0);
  assert.match(readFileSync(p.summary, 'utf8'), /未派单，等主对话/);
  proofs();
  await attempt(evidence);
  assert.equal(dispatches, 1);
  console.log('交班反例、缺证、伪证、遗漏前置、重复动作与完整证据通过');
  now = Date.now();
  await role('main');
  const epoch = (await state()).epoch;
  delete process.env.FLEET_EPOCH;
  await assert.rejects(mainCommand(p, () => assert.fail()), /主对话/);
  process.env.FLEET_EPOCH = epoch;
  assert.equal(await mainCommand(p, () => 'ok'), 'ok');
  const briefPath = join(root, 'test.brief.md');
  write(briefPath, 'test');
  write(briefPath.replace(/md$/, 'json'), { project: root, dispatch_owner: p.owner });
  write(join(runs, 'fake.json'), { name: 'fake', runId: 'fake', detach: true, status: 'running',
    startedAt: new Date().toISOString(), model: 'fake', briefPath });
  write(join(runs, 'fake.asks'), { kind: 'resource', id: 'q', runId: 'fake', text: 'test', at: new Date().toISOString() });
  const away = run('standby', 'away', root);
  assert.equal(away.status, 0, away.stderr);
  for (const args of [['say', 'fake', 'test', '--ask', 'q'], ['stop', 'fake'], ['close', 'fake', '--accepted'],
    ['asks', 'close', 'fake', 'q', '--reason', 'test']]) {
    const result = run(...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Mini 替班/, result.stderr);
  }
  const denied = spawnSync(join(import.meta.dirname, '../bin/fleet-go'),
    ['new', 'fixture', '--goal', 'test', '--project', root, '--on', 'local', '--local-reason', 'test'],
    { cwd: root, encoding: 'utf8', timeout: 10000 });
  assert.match(denied.stderr, /Mini 替班/, denied.stderr);
  const { launchDetached } = await import('../src/detach.mjs');
  await assert.rejects(launchDetached('unused', [], { briefPath }), /Mini 替班/);
  delete process.env.FLEET_EPOCH;
  assert.match(run('say', 'fake', 'test', '--ask', 'q').stderr, /Mini 替班/);
  process.env.FLEET_EPOCH = (await state()).epoch;
  let offered;
  await tick(p, { think: (_, rows) => {
    offered = rows.flatMap(r => r.asks.map(a => a.id));
    return { model: 'fake', summary: '模拟答复', errors: [], actions: [
      { type: 'reply', id: 'q', text: '保持现状，别退回，请补充证据。' }] };
  } });
  assert.deepEqual(offered, ['q']);
  assert.ok((await state()).sent.includes('q'));
  const back = () => promisify(execFile)(join(import.meta.dirname, '../bin/fleet'), ['standby', 'back', root], { cwd: root });
  const race = await Promise.allSettled([back(), back()]);
  assert.equal(race.filter(x => x.status === 'fulfilled').length, 1);
  assert.match(race.find(x => x.status === 'rejected').reason.stderr, /主对话/);
  process.env.FLEET_EPOCH = epoch;
  await assert.rejects(mainCommand(p, () => assert.fail()), /主对话/);
  assert.equal(await mainCommand({ project: '/other' }, () => 'unchanged'), 'unchanged');
  console.log('忙碌、预告、交还、过期、恢复、降级、入口隔离通过');
} finally { rmSync(root, { recursive: true, force: true }); }
