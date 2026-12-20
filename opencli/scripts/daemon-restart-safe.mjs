#!/usr/bin/env node
/**
 * daemon-restart-safe.mjs — 重启守护进程，并确保浏览器桥真的回来了。
 *
 * 重启会中断正在执行的命令。先查采集进程，再等扩展定时唤醒并用 doctor 验证连接。
 *
 * 用法：
 *   node daemon-restart-safe.mjs                  # 有活儿在跑就拒绝重启
 *   node daemon-restart-safe.mjs --force          # 照样重启（会打断别人）
 *   node daemon-restart-safe.mjs --busy-pattern 'my-collector'
 */
import { execFileSync } from 'node:child_process';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };

if (has('--help') || has('-h')) {
  console.log(await import('node:fs').then(({ readFileSync }) =>
    readFileSync(new URL(import.meta.url).pathname, 'utf8')
      .match(/\/\*\*([\s\S]*?)\*\//)[1].split('\n').map((l) => l.replace(/^\s*\* ?/, '')).join('\n').trim()));
  process.exit(0);
}

const sh = (cmd, args, opts = {}) => {
  try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: opts.timeoutMs ?? 60_000 }); }
  catch (error) { return String(error.stdout || '') + String(error.stderr || ''); }
};
const doctorOk = (timeoutMs) => {
  const out = sh('opencli', ['doctor'], { timeoutMs }).trim();
  try {
    const parsed = JSON.parse(out);
    if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') {
      return parsed.ok === true && parsed.data?.extensionConnected === true && parsed.data?.connectivity?.ok !== false;
    }
  } catch { /* fallback to 1.x text output */ }
  return /\[OK\]\s+Extension/.test(out);
};
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// 1) 有活儿在跑就别动
const busyPattern = val('--busy-pattern', 'tm[0-9]|sweep|semrush|similarweb|harvest|backlink/scripts');
const busy = sh('pgrep', ['-f', busyPattern]).trim();
if (busy && !has('--force')) {
  console.error('有浏览器任务在跑，拒绝重启（--force 可强行来，但会打断它们）：');
  console.error(sh('pgrep', ['-fl', busyPattern]).trim().split('\n').slice(0, 5).join('\n'));
  process.exit(2);
}

console.log('重启守护进程…');
const restartOut = sh('opencli', ['daemon', 'restart']).trim();
if (restartOut) console.log(restartOut);

const deadline = Date.now() + 60_000;
while (Date.now() < deadline) {
  if (doctorOk(Math.min(5_000, deadline - Date.now()))) {
    console.log('扩展已连接，doctor 绿。');
    process.exit(0);
  }
  const remaining = deadline - Date.now();
  if (remaining > 0) await delay(Math.min(3_000, remaining));
}

console.error('重启后 60 秒内未连接扩展。请检查 Chrome 进程、扩展状态与守护进程日志。');
process.exit(1);
