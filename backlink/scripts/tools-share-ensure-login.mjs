#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { closeSession, defaultSession, firstJson, opencli } from './opencli-core.mjs';
import { DEFAULT_DASHBOARD } from './lib-tools-share.mjs';

// Runs in the page. Only booleans and a status leave the page; credential values never do.
export function inspectPanel({ origin, submit = false }) {
  if (location.origin !== origin || location.protocol !== 'https:') return { stage: 'untrusted-origin' };
  const visible = e => Boolean(e && e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden');
  const text = document.body?.innerText || '';
  if ([...document.querySelectorAll('iframe[src*="captcha"], [class*="captcha"], input[autocomplete="one-time-code"]')].some(visible) || /验证码|人机验证|captcha|verification code/i.test(text)) return { stage: 'verification-required' };
  const password = [...document.querySelectorAll('input[type="password"]')].find(visible);
  if (!password && [...document.querySelectorAll('button')].some(e => visible(e) && /^打开$/.test(e.innerText.trim()))) return { stage: 'logged-in' };
  if (!password) return { stage: 'unknown' };
  if (!submit) return { stage: 'signed-out' };
  const form = password.form || document;
  const username = [...form.querySelectorAll('input:not([type="password"]):not([type="hidden"])')].find(e => visible(e) && /^(text|email|tel)$/i.test(e.type));
  const autofilled = e => Boolean(e?.matches(':-webkit-autofill'));
  if (!autofilled(username) || !autofilled(password)) return { stage: 'credentials-not-filled' };
  const buttons = [...form.querySelectorAll('button, input[type="submit"], [role="button"]')].filter(e => visible(e) && /^(登录|登入|log\s*in|sign\s*in)$/i.test((e.innerText || e.value || '').trim()));
  if (buttons.length !== 1) return { stage: 'login-button-unavailable' };
  buttons[0].click();
  return { stage: 'submitted' };
}

export async function runLogin({ mode, read, pause = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  let state = await read(false);
  if (state.stage === 'logged-in') return { ok: true, stage: state.stage };
  if (mode === 'check' || state.stage !== 'signed-out') return { ok: false, stage: state.stage };
  state = await read(true);
  if (state.stage !== 'submitted') return { ok: false, stage: state.stage };
  for (let i = 0; i < 10; i++) {
    await pause(1000);
    state = await read(false);
    if (state.stage === 'logged-in') return { ok: true, stage: state.stage };
    if (['verification-required', 'untrusted-origin'].includes(state.stage)) return { ok: false, stage: state.stage };
  }
  return { ok: false, stage: 'login-not-confirmed' };
}

async function main() {
  const mode = process.argv[2];
  if (!['check', 'ensure'].includes(mode) || process.argv.length !== 3) throw new Error('Usage: tools-share-ensure-login.mjs check|ensure');
  const url = process.env.TOOLS_SHARE_DASHBOARD_URL || DEFAULT_DASHBOARD;
  if (!url) throw new Error('Set TOOLS_SHARE_DOMAIN or TOOLS_SHARE_DASHBOARD_URL.');
  const origin = new URL(url).origin;
  if (!origin.startsWith('https://')) throw new Error('Dashboard must use HTTPS.');
  const session = defaultSession('tools-share-login');
  try {
    await opencli(['browser', session, 'open', url]);
    await new Promise(resolve => setTimeout(resolve, 5000));
    const read = async submit => firstJson((await opencli(['browser', session, 'eval', `JSON.stringify((${inspectPanel.toString()})(${JSON.stringify({ origin, submit })}))`])).stdout);
    const result = await runLogin({ mode, read });
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  } finally { await closeSession(session); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => { console.error(/group/i.test(error.message) ? 'OpenCLI group is unavailable; check the group configuration.' : 'Tools Share login check failed; check browser and dashboard configuration.'); process.exitCode = 1; });
