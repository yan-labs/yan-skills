import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const minute = 60_000;
const digest = value => createHash('sha256').update(String(value)).digest('hex');
// Only a fixed command label and hashes cross IPC, never arguments or results.
export function observeStep(kind, command, result) {
  if (!process.connected || !process.env.FLEET_DETACHED_RUN_ID) return;
  const pair = command && result != null ? digest(JSON.stringify([command, result])) : undefined;
  const label = command && /^(git status|git diff|pwd|ls|cat|Read|Edit|Write|Grep|Bash|Glob|curl|gh|node|pnpm|python3|sleep|make test|make|ssh|npm|apply_patch)(?:\s|$)/.exec(command)?.[1];
  const unknown = (kind === '工具开始' || !!command) && !/^(?:git status|git diff|pwd|ls|Read|Edit|Write|Grep|Glob|apply_patch)$/.test(command);
  process.send({ rescueStep: { kind, pair, label, unknown } });
}

const local = a => typeof a === 'string' && /^(只读|read|readonly|改代码|修复|本地提交|本地测试|测试)$/.test(a);
const allowed = ({auth, actions}) => Array.isArray(auth) && auth.length > 0 &&
  auth.every(a => ['review','local','local-commit'].includes(a)) &&
  Array.isArray(actions) && actions.length > 0 && actions.every(local);

export function safeScope(rec) {
  if (!allowed(rec) || rec.resumeBlocked || rec.triageAuto || rec.handoffOnly || rec.desktopReceipt ||
      rec.rescue?.unknown || ['run-many','gemini-app:carbon'].includes(rec.model) || !rec.briefPath) return false;
  try {
    const text = readFileSync(rec.briefPath, 'utf8');
    const meta = JSON.parse(readFileSync(rec.briefPath.replace(/\.md$/, '.json'), 'utf8'));
    const goal = text.split(/^#+[ \t]+/m).filter(section => /^目标\s/.test(section)).join(' ').slice(2).trim();
    const actions = [...text.matchAll(/^动作[ \t]*[:：](.*)$/gm)].map(m => m[1]);
    if (meta.last_action != null) actions.push(meta.last_action);
    return meta.grants?.version === 1 && allowed(meta.grants) && actions.length > 0 &&
      !['push','deploy_test','deploy_prod','paid','deploy_target'].some(k => meta.grants[k]) &&
      actions.every(line => line.split(/[、,，/]/).every(a => local(a.trim()))) && /本地|只读|审查|复核|核对|检查|修复|代码|测试|review|local/i.test(goal) &&
      !/发布|上线|部署|删除|清理|付款|支付|付费|推送|合入|合并|外发|发送|通知|发信|发帖|邮件|充值|转账|生产|线上|外部|写入|评论|开\s*PR|push|deploy|publish|release|delete|post|payment|merge|upload|webhook|send|email|comment|create|remove|rollout|production|billing|curl|\bgh\b/i.test([goal,meta.goal,rec.goal].join(' '));
  } catch { return false; }
}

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
    observe({kind, pair, label, unknown}, at) {
      if (unknown) state.unknown = true;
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
      if (reason === '满60分钟') return 'fresh';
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
