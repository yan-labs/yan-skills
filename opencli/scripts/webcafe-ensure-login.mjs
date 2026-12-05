#!/usr/bin/env node
// 检查 Web.Cafe 登录；必要时尝试现有 Google 登录。依赖本机 Chrome 和 OpenCLI。
// 不选择无法辨认的账号，也不处理验证码。2026-12-06 验证已有登录态。
import { execFileSync } from 'node:child_process';
import { defaultSession } from './opencli-core.mjs';
const cli = '/Users/<user>/Library/pnpm/bin/opencli';
const session = defaultSession('webcafe-login');
function run(...args) {
  const result = JSON.parse(execFileSync(cli, ['browser', '--session', session, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  if (!result.ok) throw new Error('OpenCLI 操作失败');
  return result.data;
}
function state() {
  return run('eval', `(() => ({origin:location.origin, path:location.pathname, feedback:document.body.innerText.includes('我的反馈'), target:document.body.innerText.includes('两个已发布站点 PVUV 一直全零'), reply:document.body.innerText.includes('哥飞回复：请帮忙补三样'), login: [...document.querySelectorAll('button,a')].some(e=>e.textContent.trim()==='登录')}))()`);
}
try {
  run('--window', 'dedicated', 'open', 'https://new.web.cafe/sites');
  let s = state();
  if (!s.feedback && s.login) {
    run('eval', `(() => {const e=[...document.querySelectorAll('button,a')].find(x=>x.textContent.trim()==='登录'); if(e)e.click(); return !!e})()`);
    const clicked = run('eval', `(() => {const e=[...document.querySelectorAll('button,a')].find(x=>x.textContent.includes('使用 Google 登录')); if(e)e.click(); return !!e})()`);
    if (!clicked) throw new Error('Google 登录入口不可用');
    try { run('wait', 'text', '我的反馈', '--timeout', '15000'); } catch { throw new Error('Google 登录未自动完成，停止以免误选账号'); }
    s = state();
  }
  if (s.origin !== 'https://new.web.cafe' || !s.feedback || !s.target || !s.reply) throw new Error('未确认目标账号或登录尚未完成；停止以免误选账号');
  const verified = run('eval', `(async () => { const r = await fetch('/api/my-sites/feedback', {cache:'no-store'}); if (!r.ok) return false; const data = await r.json(); return data.mine?.some(x => x.uid === '<feedback-uid>' && x.title.includes('两个已发布站点 PVUV') && x.reply?.includes('请帮忙补三样')) === true; })()`);
  if (!verified) throw new Error('未能核实目标反馈编号');
  console.log('登录验证通过：目标反馈编号及回复已核实。');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  try { run('close'); } catch { console.error('会话关闭失败'); process.exitCode = 1; }
}
