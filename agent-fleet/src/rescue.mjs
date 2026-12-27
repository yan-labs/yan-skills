import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { collectDescendantPids } from './pid.mjs';

const minute = 60_000;
const digest = value => createHash('sha256').update(String(value)).digest('hex');
const writes = /\b(?:git\s+push|gh\s+\w+\s+(?:create|merge|edit|delete)|deploy|publish|release|delete|remove|rm|rmdir|drop|truncate|payment|checkout\.stripe|kubectl\s+apply|curl\b.*(?:-X\s*(?:POST|PUT|DELETE|PATCH)|--data|-d\s))\b|发布|上线|部署|删除|付款|支付|生产写入/iu;

// No command arguments, result text or credentials cross the supervisor channel.
export function observeStep(kind, command, result) {
  if (!process.connected || !process.env.FLEET_DETACHED_RUN_ID) return;
  const pair = command && result != null ? digest(JSON.stringify([command, result])) : undefined;
  process.send({ rescueStep: { kind, pair, write: !!command && writes.test(command) } });
}

export function safeScope(rec) {
  return (rec.auth || []).every(a => ['review','readonly-web','local','local-commit'].includes(a)) &&
    (rec.readonly || rec.actions?.length > 0) &&
    (rec.actions || []).every(a => /^(只读|read|readonly|改代码|修复|本地提交|本地测试|测试)$/.test(a)) &&
    !rec.resumeBlocked && !rec.triageAuto && !rec.handoffOnly && !rec.externalWrite &&
    !rec.desktopReceipt && !rec.rescue?.write && !['run-many','gemini-app:carbon'].includes(rec.model);
}

// Compare only this worker's descendants. CPU time is cumulative, unlike %CPU.
export function toolActivity(pid) {
  const lines = execFileSync('/bin/ps', ['-ax', '-o', 'pid=,ppid=,time='], { encoding:'utf8', timeout:2000 });
  const rows = lines.trim().split('\n').map(line => {
    const [id, parent, cpu] = line.trim().split(/\s+/);
    return { pid:Number(id), ppid:Number(parent), cpu:cpu.split('.')[0] };
  });
  const tree = new Set(collectDescendantPids(pid, rows));
  return rows.filter(row => tree.has(row.pid)).map(row => row.pid + ':' + row.cpu).join(',');
}

export function createRescue(now) {
  const state = { activeMs: 0, attempts: [], step: '等待首次输出', progressAt: now };
  let tick = now, waiting = false, lastPair, repeats = 0, started = false, warned = false;
  return {
    state,
    advance(at, paused) {
      if (!waiting && !paused) state.activeMs += Math.max(0, at - tick);
      if (paused || waiting) {
        state.progressAt = at;
        repeats = 0;
        lastPair = undefined;
      }
      waiting = paused;
      tick = at;
    },
    restart(at, fresh) {
      if (fresh) { state.activeMs = 0; warned = false; }
      tick = state.progressAt = at;
      started = false;
      repeats = 0;
      lastPair = undefined;
      state.step = '等待首次输出';
    },
    observe({kind, pair, write}, at) {
      if (write) state.write = true;
      if (pair) {
        repeats = pair === lastPair ? repeats + 1 : 1;
        lastPair = pair;
      }
      started = true;
      state.step = kind;
      state.progressAt = at;
    },
    check(at, { paused, busy, safe, session }) {
      this.advance(at, paused);
      if (paused || state.alert) return;
      const idle = at - state.progressAt;
      const reason = state.activeMs >= 60 * minute ? '满60分钟' :
        repeats >= 3 ? '连续三次命令和结果相同' :
        !started && idle >= 5 * minute ? '5分钟未启动' :
        idle >= 20 * minute ? '20分钟无进展' : null;
      if (!reason) {
        if (!warned && state.activeMs >= 45 * minute) {
          warned = true;
          return 'wrap';
        }
        return;
      }
      state.reason = reason;
      if (!safe) return 'alert';
      if (busy) return;
      if (reason === '满60分钟') return 'fresh';
      if (state.attempts.length >= 2) return 'alert';
      if (!started) {
        if (state.attempts.includes('retry')) return 'alert';
        return state.attempts.length ? 'fresh' : 'retry';
      }
      return session && !state.attempts.includes('resume') ? 'resume' : 'fresh';
    },
  };
}

export function checkpointPrompt(prompt) {
  const note = process.env.FLEET_RESCUE_NOTE;
  return note && process.env.FLEET_DETACHED_RUN_ID && !prompt.endsWith(note) ? prompt + '\n\n' + note : prompt;
}
