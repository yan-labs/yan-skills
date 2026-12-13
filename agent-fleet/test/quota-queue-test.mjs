import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'fleet-quota-queue-'));
process.env.AGENT_FLEET_RUNS_DIR = dir;
process.env.FLEET_CODE_CAPACITY = '4';
delete process.env.FLEET_SLOT_CAPACITY;
delete process.env.FLEET_CODEX_QUOTA_LIMIT;
delete process.env.FLEET_STRICT;

const { registerQueue, acquireSlot, queueRecord, setSlotState, saveCodexQuota, isCodexQuotaLimited, readCodexCredits } = await import('../src/queue.mjs');
const { collectStatus, formatStatusHuman, codexQuotaWaitHint, CODEX_QUOTA_WAIT_HINT_MS } = await import('../src/control.mjs');

try {
  const futureReset = Math.floor(Date.now() / 1000) + 6 * 86400;
  saveCodexQuota({ primary: { usedPercent: 100, resetsAt: futureReset } });

  // 1. 额度满时，更早排队的 gpt 单不能挡住后来的 agy 和 apily-neon 单
  await registerQueue({ runId: 'early-gpt', name: 'early-gpt', model: 'gpt-6.3-astra' });
  const earlyPath = join(dir, 'early-gpt.queue.json');
  const earlyRow = JSON.parse(readFileSync(earlyPath, 'utf8'));
  earlyRow.createdAt = Date.now() - 900 * 60_000;
  writeFileSync(earlyPath, JSON.stringify(earlyRow) + '\n');

  assert.equal(await acquireSlot('early-gpt'), false, '额度满时 gpt 单应保持排队');

  await registerQueue({ runId: 'later-agy', name: 'later-agy', model: 'agy' });
  assert.equal(await acquireSlot('later-agy'), true, '更早排队的 gpt 单不应挡住后来的 agy 单');
  assert.equal(queueRecord('later-agy').state, 'running');

  await registerQueue({ runId: 'later-apily', name: 'later-apily', model: 'apily-neon' });
  assert.equal(await acquireSlot('later-apily'), true, '更早排队的 gpt 单不应挡住后来的 apily-neon 单');
  assert.equal(queueRecord('later-apily').state, 'running');

  // 2. 反向验证：非 gpt 单仍遵守同池 FIFO（容量满后恢复时按先后顺序）
  await setSlotState('later-agy', 'done');
  await setSlotState('later-apily', 'done');

  // 3. 额度恢复后，更早排队的 gpt 单可正常拿到槽位
  saveCodexQuota({ primary: { usedPercent: 15, resetsAt: 0 } });
  assert.equal(await acquireSlot('early-gpt'), true, '额度恢复后 gpt 单应正常获取槽位');
  assert.equal(queueRecord('early-gpt').state, 'running');
  await setSlotState('early-gpt', 'done');

  // 4. status 提示：排队超 30 分钟且等 Codex 额度时标明“等 Codex 额度到 <时间>”
  saveCodexQuota({ primary: { usedPercent: 100, resetsAt: futureReset } });
  const now = Date.now();
  const longStart = new Date(now - 45 * 60_000).toISOString();
  const shortStart = new Date(now - 10 * 60_000).toISOString();

  await registerQueue({ runId: 'gpt-long-q', name: 'gpt-long-q', model: 'gpt-6.3-astra' });
  const longQPath = join(dir, 'gpt-long-q.queue.json');
  const longQ = JSON.parse(readFileSync(longQPath, 'utf8'));
  longQ.createdAt = now - 45 * 60_000;
  writeFileSync(longQPath, JSON.stringify(longQ) + '\n');
  writeFileSync(join(dir, 'gpt-long-q.json'), JSON.stringify({
    detach: true, runId: 'gpt-long-q', name: 'gpt-long-q', model: 'gpt-6.3-astra',
    status: 'running', pid: process.pid, cwd: dir, startedAt: longStart,
  }));

  await registerQueue({ runId: 'gpt-short-q', name: 'gpt-short-q', model: 'gpt-6.3-astra' });
  writeFileSync(join(dir, 'gpt-short-q.json'), JSON.stringify({
    detach: true, runId: 'gpt-short-q', name: 'gpt-short-q', model: 'gpt-6.3-astra',
    status: 'running', pid: process.pid, cwd: dir, startedAt: shortStart,
  }));

  await registerQueue({ runId: 'agy-long-q', name: 'agy-long-q', model: 'agy' });
  const agyQPath = join(dir, 'agy-long-q.queue.json');
  const agyQ = JSON.parse(readFileSync(agyQPath, 'utf8'));
  agyQ.createdAt = now - 45 * 60_000;
  writeFileSync(agyQPath, JSON.stringify(agyQ) + '\n');
  writeFileSync(join(dir, 'agy-long-q.json'), JSON.stringify({
    detach: true, runId: 'agy-long-q', name: 'agy-long-q', model: 'agy',
    status: 'running', pid: process.pid, cwd: dir, startedAt: longStart,
  }));

  const rows = collectStatus({ active: true, reconcile: false });
  const longGptRow = rows.find(r => r.runId === 'gpt-long-q');
  const shortGptRow = rows.find(r => r.runId === 'gpt-short-q');
  const longAgyRow = rows.find(r => r.runId === 'agy-long-q');

  assert.match(longGptRow?.codexQuotaWait || '', /^等 Codex 额度到 \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  assert.match(formatStatusHuman([longGptRow]), /排队=等 Codex 额度到 \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2}/);
  assert.equal(shortGptRow?.codexQuotaWait, undefined, '排队未满 30 分钟不显示额度等待提示');
  assert.doesNotMatch(formatStatusHuman([shortGptRow]), /等 Codex 额度/);
  assert.equal(longAgyRow?.codexQuotaWait, undefined, '非 gpt 单不显示 Codex 额度等待提示');

  // 5. setSlotState 重新入队会更新 queuedAt，避免把刚重新入队的旧任务误判为已排队超 30 分钟
  await setSlotState('gpt-long-q', 'queued');
  assert.ok(Number.isFinite(queueRecord('gpt-long-q').queuedAt));
  const requeuedRow = collectStatus({ active: true, reconcile: false }).find(r => r.runId === 'gpt-long-q');
  assert.equal(requeuedRow?.codexQuotaWait, undefined, '刚重新入队未满 30 分钟不误报');

  // 6. codexQuotaWaitHint 边界：无 resetsAt 与已过重置时间
  assert.equal(
    codexQuotaWaitHint(
      { state: 'queued', model: 'gpt-6.3-astra', startedAt: longStart },
      { quota: { usedPercent: 100, resetsAt: 0 }, queuedAt: now - CODEX_QUOTA_WAIT_HINT_MS, now },
    ),
    '等 Codex 额度重置',
  );
  assert.equal(
    codexQuotaWaitHint(
      { state: 'queued', model: 'gpt-6.3-astra', startedAt: longStart },
      { quota: { usedPercent: 100, resetsAt: Math.floor(now / 1000) - 60 }, queuedAt: now - CODEX_QUOTA_WAIT_HINT_MS, now },
    ),
    null,
    '已过重置时间不提示',
  );

  // 7. 积分开关：额度快照满、开关有效时 gpt 单照常拿槽位且不显示等额度提示；关闭、过期、写坏都回到排队
  for (const id of ['gpt-long-q', 'gpt-short-q', 'agy-long-q']) await setSlotState(id, 'done');  // 前面场景留下的排队单，先收尾免得按先后顺序挡路
  saveCodexQuota({ primary: { usedPercent: 100, resetsAt: futureReset } });
  const creditsFile = join(dir, '.codex-credits.json');
  const writeCredits = data => writeFileSync(creditsFile, typeof data === 'string' ? data : JSON.stringify(data));
  const quota = { usedPercent: 100, resetsAt: futureReset };
  const hour = 3600_000;
  assert.equal(isCodexQuotaLimited(quota), true, '没有开关文件时按额度排队');
  await registerQueue({ runId: 'credits-gpt', name: 'credits-gpt', model: 'gpt-6.3-astra' });
  for (const [label, data] of [
    ['关闭', { enabled: false, until: new Date(Date.now() + hour).toISOString() }],
    ['已过期', { enabled: true, until: new Date(Date.now() - 1000).toISOString() }],
    ['有效期写坏', { enabled: true, until: '明天' }],
    ['enabled 不是 true', { enabled: 'yes' }],
    ['文件损坏', '{坏'],
  ]) {
    writeCredits(data);
    assert.equal(readCodexCredits(), null, label);
    assert.equal(isCodexQuotaLimited(quota), true, label + '时仍按额度排队');
    assert.equal(await acquireSlot('credits-gpt'), false, label + '时 gpt 单保持排队');
  }
  writeCredits({ enabled: true, until: new Date(Date.now() + hour).toISOString(), reason: '测试' });
  assert.equal(isCodexQuotaLimited(quota), false, '开关有效时额度满也不算限制');
  assert.equal(isCodexQuotaLimited(quota, Date.now() + 2 * hour), true, '到期后回到按额度排队');
  assert.equal(
    codexQuotaWaitHint({ state: 'queued', model: 'gpt-6.3-astra', startedAt: longStart }, { quota, queuedAt: now - CODEX_QUOTA_WAIT_HINT_MS, now: Date.now() }),
    null, '开关有效时不提示等额度');
  assert.equal(await acquireSlot('credits-gpt'), true, '开关有效时 gpt 单应拿到槽位');
  assert.equal(queueRecord('credits-gpt').state, 'running');
  await setSlotState('credits-gpt', 'done');
  writeCredits({ enabled: true, until: null });
  assert.equal(isCodexQuotaLimited(quota), false, '无期限开关有效');
  rmSync(creditsFile);
  assert.equal(isCodexQuotaLimited(quota), true, '开关文件删掉后按额度排队');

  console.log('PASS quota-queue');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
