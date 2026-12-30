import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const minute = 60_000;
const digest = value => createHash('sha256').update(String(value)).digest('hex');
// Only a fixed command label and hashes cross IPC, never arguments or results.
export function observeStep(kind, command, result) {
  if (!process.connected || !process.env.FLEET_DETACHED_RUN_ID) return;
  const pair = command && result != null ? digest(JSON.stringify([command, result])) : undefined;
  const label = command && /^(git status|git diff|pwd|ls|cat|Read|Edit|Write|Grep|Bash|Glob|curl|gh|node|pnpm|python3|sleep|make test|make|ssh|npm|apply_patch)(?:\s|$)/.exec(command)?.[1];
  process.send({ rescueStep: { kind, pair, label } });
}

// Compare the live grant and the brief with the launch snapshot, including
// amendments that stay inside the allowlist (e.g. local -> local-commit).
export function rescueScope(rec) {
  if (rec.resumeBlocked || rec.triageAuto || rec.handoffOnly || rec.desktopReceipt ||
      (['run-many','gemini-app:carbon'].includes(rec.model) || String(rec.model || '').startsWith('opencode:')) || !rec.briefPath) return;
  try {
    const text = readFileSync(rec.briefPath, 'utf8');
    const meta = JSON.parse(readFileSync(rec.briefPath.replace(/\.md$/, '.json'), 'utf8'));
    const g = meta.grants;
    if (g?.version !== 1 || g.deploy_test || g.deploy_prod || g.paid || g.deploy_target ||
        !Array.isArray(g.auth) || !g.auth.length || !Array.isArray(g.actions) ||
        !g.auth.every(a => ['review','readonly-web','local','local-commit'].includes(a)) ||
        JSON.stringify(g.auth) !== JSON.stringify(rec.auth) ||
        JSON.stringify(g.actions) !== JSON.stringify(rec.actions)) return;
    const goal = text.match(/^#+[ \t]+目标\s+([^\n]+)/m)?.[1] || '';
    if (/^(?:请|执行|直接|立即|自动|完成|将.*?)?(?:部署|上线|发布到|合并到|合入|删除|清理|付款|支付|充值|对外发|发邮件|写入生产|修改线上)/.test(goal.trim())) return;
    const lines = [...text.matchAll(/^动作[ \t]*[:：](.*)$/gm)].map(m => m[1]);
    if (meta.last_action != null) lines.push(meta.last_action);
    const actions = [...g.actions, ...lines.flatMap(line => line.split(/[、,，/]/).map(a => a.trim()).filter(Boolean))];
    const push = g.push === true && g.auth.includes('local-commit') && !!g.repo &&
      /^fleet\/[\w./-]+$/.test(meta.worktree?.branch) && meta.worktree.path === g.repo;
    if ((g.push && !push) || !actions.every(a =>
      /^(只读|read|readonly|改代码|修复|本地提交|本地测试|测试)$/.test(a) ||
      (push && /^((?:改代码并)?推送(?:(?:功能)?分支)?(?:并?开\s*PR)?|开\s*PR)$/i.test(a)))) return;
    return digest(JSON.stringify([g,meta.worktree,meta.last_action,text]));
  } catch { return; }
}

export const safeScope = rec => !!rescueScope(rec);

export function createRescue(now) {
  const state = { activeMs: 0, attempts: [], step: '等待首次输出', progressAt: now };
  let tick = now, waiting = false, lastPair, repeats = 0, started = false, jump = false;
  return {
    state,
    advance(at, paused) {
      jump = at < tick || at - tick > minute;
      if (!waiting && !paused && !jump) state.activeMs += at - tick;
      if (paused || waiting || jump) {
        state.progressAt = at;
        repeats = 0;
        lastPair = undefined;
      }
      waiting = paused;
      tick = at;
    },
    restart(at, fresh) {
      if (fresh) state.activeMs = 0;
      tick = state.progressAt = at;
      started = false; repeats = 0; lastPair = undefined;
      state.step = '等待首次输出';
    },
    observe({kind, pair, label}, at) {
      if (kind === '工具开始') {
        state.tool = label || '未知工具';
        state.toolAt = state.activeMs;
      }
      if (!pair && kind !== '工具完成' && (kind !== '工具开始' || !label || ['Edit','Write','apply_patch'].includes(label))) {
        lastPair = undefined;
        repeats = 0;
      }
      if (pair) {
        repeats = pair === lastPair ? repeats + 1 : 1;
        lastPair = pair;
      }
      started = true;
      state.step = kind;
      state.progressAt = at;
    },
    check(at, { paused, codex, session }) {
      this.advance(at, paused);
      if (paused || jump || state.alert) return;
      const idle = at - state.progressAt;
      const reason = !codex && state.activeMs >= 60 * minute ? '满60分钟' :
        repeats >= 3 ? '连续三次命令和结果相同' :
        !started && idle >= 5 * minute ? '5分钟未启动' :
        idle >= 20 * minute ? '20分钟无进展' : null;
      if (!reason) return;
      state.reason = reason;
      if (repeats >= 3) return 'alert';
      if (reason === '满60分钟') return idle >= 20 * minute ? 'fresh' : 'alert';
      if (!started && !state.attempts.length) return 'retry';
      if (!started && state.attempts[0] !== 'resume') return 'alert';
      if (state.attempts.length >= 2) return 'alert';
      return session && !state.attempts.includes('resume') ? 'resume' : 'fresh';
    },
  };
}

export function checkpointPrompt(prompt) {
  const note = process.env.FLEET_RESCUE_NOTE;
  return note && process.env.FLEET_DETACHED_RUN_ID && !prompt.endsWith(note) ? prompt + '\n\n' + note : prompt;
}
