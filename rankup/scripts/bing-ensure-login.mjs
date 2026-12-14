#!/usr/bin/env node
// Bing Webmaster 登录和取数，2026-12-14 实测（ego Default 优先，无 Google/Bing 登录态或 ego 不可用时自动回退 opencli 真实 Chrome）。
// check 只检查登录，ensure 可用已登录的 Google 账号恢复。账号不唯一或遇安全验证时停止。
// 退出码 0 表示成功，1 表示未登录或取数失败（见 stage），2 表示参数错误。
// 用法：node bing-ensure-login.mjs check|ensure [--site example.com]
// 环境变量：OPENCLI_BACKEND=auto|ego|opencli（缺省 auto：先 ego，未登录/无 Google 态自动回退 opencli）。
// 登录成功后列出站点。指定域名时按全部来源汇总最新 28 个连续报告日，不导入网站或提交地图。
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unwrapOpencliEval } from './lib-opencli-envelope.mjs'

export const SITE_SELECTOR = 'button[aria-label="Select website"],button[aria-label="Select site"],button[aria-label="选择网站"]'
const FALLBACK_STAGES = new Set([
  'open',
  'signed-out',
  'stop-google-signed-out',
  'stop-origin',
  'stop-verification',
  'wait-after-open',
  'wait-after-login',
  'wait-after-google',
  'wait-after-account',
  'wait-after-continue',
  'ego-runtime-or-cleanup',
])

export function usage() {
  return [
    '用法：node bing-ensure-login.mjs check|ensure [--site example.com]',
    'check 只检查登录态；ensure 可通过已登录 Google 账号自动恢复。两者都列出站点，不导入网站或提交地图。',
    '--site 另按全部来源汇总最新 28 个连续报告日的点击与展示。',
    '环境变量：OPENCLI_BACKEND=auto|ego|opencli（默认 auto：ego 优先，未登录/缺 Google 态自动回退 opencli）。',
  ].join('\n')
}

export function parseCliArgs(argv, env = process.env) {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true }
  const [mode, flag, site, ...extra] = argv
  if (!['check', 'ensure'].includes(mode) || extra.length || (flag !== undefined &&
    (flag !== '--site' || !site || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(site)))) {
    return { error: '参数错误' }
  }
  const backend = String(env.OPENCLI_BACKEND || 'auto').trim().toLowerCase()
  if (!['auto', 'ego', 'opencli'].includes(backend)) {
    return { error: `无效 OPENCLI_BACKEND：${backend}（仅支持 auto / ego / opencli）` }
  }
  return { mode, site: site?.toLowerCase(), backend }
}

export function shouldFallbackToOpencli(egoResult, backend = 'auto') {
  if (backend !== 'auto' || !egoResult || egoResult.ok) return false
  return FALLBACK_STAGES.has(egoResult.stage)
}

export function summarize(csv) {
  // Bing 的每日导出为带引号的 CSV。只接受日期、点击、展示的确定列顺序。
  const [header, ...lines] = csv.replace(/^\uFEFF/, '').trim().split(/\r?\n/)
  if (!/^"(Date|日期)","(Clicks|点击次数|点击量)","(Impressions|展示次数|展示量|展现次数)"/i.test(header)) throw Error()
  const days = lines.map(line => {
    const m = /^"(\d{1,4})[/-](\d{1,2})[/-](\d{1,4})(?: [^"]*)?","(\d+)","(\d+)"(?:,|$)/.exec(line)
    if (!m) throw Error()
    const [a, b, c, clicks, impressions] = m.slice(1).map(Number)
    const [year, month, day] = a > 999 ? [a, b, c] : [c, a, b]
    const time = Date.UTC(year, month - 1, day)
    const date = new Date(time).toISOString().slice(0, 10)
    if (year < 2000 || date !== [year, month, day].map(n => String(n).padStart(2, '0')).join('-')) throw Error()
    return { date, time, clicks, impressions }
  }).sort((a, b) => a.time - b.time).slice(-28)
  if (days.length !== 28 || days.some((d, i) => i && d.time - days[i - 1].time !== 86400000)) throw Error()
  const sum = key => days.reduce((n, d) => n + d[key], 0)
  return { from: days[0].date, to: days.at(-1).date, days: 28, clicks: sum('clicks'), impressions: sum('impressions') }
}

// 供 ego 与 opencli 共同注入页面的纯状态判定函数：只标记本次要点击的控件，不回传账号、认证地址或网页正文。
export function detectPageState({ selector, actions, mark }) {
  const text = document.body?.innerText || ''
  const visible = el => Boolean(el && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden')
  const controls = 'button,a,[role=button],.signInCard,[data-identifier]'
  const elements = [...document.querySelectorAll(controls)]
  const find = fn => elements.findIndex(e => visible(e) && fn(e))
  const action = (type, index) => {
    if (actions.includes(type)) return
    const target = '[data-rankup-bing-action]'
    if (mark) {
      document.querySelectorAll(target).forEach(e => e.removeAttribute('data-rankup-bing-action'))
      elements[index].setAttribute('data-rankup-bing-action', type)
    }
    return { type, selector: target }
  }
  if (location.protocol !== 'https:') return { type: 'stop-origin' }
  if ([...document.querySelectorAll('input[type=password],input[autocomplete=one-time-code],iframe[src*="recaptcha"]')].some(visible)
    || /captcha|verify it.s you|passkey|two.step verification|验证码|身份验证|人机验证|通行密钥|两步验证/i.test(text)) return { type: 'stop-verification' }
  if (location.hostname === 'accounts.google.com') {
    if (/\/challenge\//i.test(location.pathname)) return { type: 'stop-verification' }
    if (document.querySelector('input[type=checkbox],[role=checkbox]') || /wants access|请求访问|要求存取|权限请求/i.test(text)) return { type: 'stop-permissions' }
    const visibleIdentifiers = elements.filter(e => e.matches('[data-identifier]') && visible(e))
    if ([...document.querySelectorAll('input#identifierId,input[name=identifier],input[type=email]')].some(visible)
      || (/\/signin\/identifier/i.test(location.pathname) && text.trim().length > 20 && visibleIdentifiers.length === 0)) {
      return { type: 'stop-google-signed-out' }
    }
    if (!/\bbing\.com\b|Bing Webmaster/i.test(text)) return
    if (/Choose an account|Select an account|选择帐[户号]|选择账号|選擇帳戶/i.test(text)) {
      const choices = visibleIdentifiers.filter(e => !/signed out|已退出|已登出/i.test(e.innerText))
      if (choices.length > 1) return { type: 'stop-ambiguous-account' }
      if (choices.length === 1) return action('account', elements.indexOf(choices[0]))
      if (visibleIdentifiers.length > 0) return { type: 'stop-google-signed-out' }
    }
    if (/signing back in|您正在重新登录|正在重新登入/i.test(text)) {
      const i = find(e => e.matches('button') && /^(Continue|继续|繼續)$/i.test(e.innerText.trim()))
      if (i >= 0) return action('continue', i)
    } else if (/consent/.test(location.pathname) && text.trim()) return { type: 'stop-permissions' }
    return
  }
  if (location.hostname !== 'www.bing.com' || !location.pathname.startsWith('/webmasters')) return { type: 'stop-origin' }
  if (visible(document.querySelector(selector))) return { type: 'dashboard' }
  const google = find(e => (e.matches('.signInCard') && e.querySelector('svg title')?.textContent === 'logo_google')
    || /^(Sign in with Google|Continue with Google|使用 Google 登录)$/i.test(e.innerText?.trim()))
  if (google >= 0) return action('google', google)
  const login = find(e => /^(Sign in|Log in|登录|登入)$/i.test(e.innerText?.trim()))
  if (login >= 0) return action('login', login)
}

async function runEgoInner({ mode, site, space, selector }) {
  const task = await taskSpace(space, { profileId: 'Default' })
  let page
  const actions = []
  let stage = 'open'
  try {
    page = task.page('p1')
    await page.goto('https://www.bing.com/webmasters/')
    for (;;) {
      stage = 'wait-after-' + (actions.at(-1) || 'open')
      const readState = async () => {
        await page.waitForFunction(detectPageState, { selector, actions }, { timeout: 25000 })
        return page.evaluate(detectPageState, { selector, actions, mark: mode === 'ensure' })
      }
      // 自动回跳可能在读取时销毁文档。只重读，不重放点击。
      const s = await readState().catch(error => {
        if (!/context.*destroyed|cannot find context|document.*changed/i.test(error.message)) throw error
        return readState()
      })
      if (!s || actions.includes(s.type)) throw Error()
      if (s.type === 'dashboard') break
      stage = s.type
      if (!s.selector) throw Error()
      if (mode === 'check') return { ok: false, backend: 'ego', stage: 'signed-out', actions }
      actions.push(s.type)
      await page.click(s.selector, { label: 'Bing sign in ' + s.type })
    }
    stage = 'site-list'
    await page.click(selector, { label: 'List Bing Webmaster sites' })
    await page.waitForSelector('a[role=option][href*="siteUrl="]', { state: 'visible' })
    const sites = await page.evaluate(() => [...document.querySelectorAll('a[role=option][href*="siteUrl="]')].map(e => {
      const url = new URL(e.href).searchParams.get('siteUrl')
      if (!/^https?:\/\/[a-z0-9.-]+\/?$/i.test(url)) throw Error()
      return url
    }))
    if (!sites.length) throw Error()
    const result = { ok: true, backend: 'ego', actions, siteCount: sites.length, sites }
    if (!site) return result
    const matches = sites.filter(u => new URL(u).hostname === site)
    if (matches.length !== 1) return { ...result, ok: false, stage: 'site-missing-or-ambiguous' }
    stage = 'performance'
    await page.goto('https://www.bing.com/webmasters/searchperf?siteUrl=' + encodeURIComponent(matches[0]))
    await page.waitForFunction(({ url, selector, site }) =>
      location.origin === 'https://www.bing.com' && location.pathname === '/webmasters/searchperf'
      && new URL(location.href).searchParams.get('siteUrl') === url
      && document.querySelector(selector)?.innerText.split('\n').some(s => s.trim().replace(/\/$/, '') === site)
      && [...document.querySelectorAll('[aria-haspopup],[role=combobox]')].some(e => /^(All|全部|所有)$/i.test(e.innerText.trim().split('\n')[0]))
      && document.querySelector('table tr')?.cells.length >= 29,
      { url: matches[0], selector, site }, { timeout: 30000 })
    stage = 'download'
    const [file] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }),
      page.click('button[aria-label="Download"],button[aria-label="下载"]', { label: 'Download daily search performance' })])
    try {
      stage = 'daily-csv'
      const fs = await import('node:fs/promises')
      const csv = await fs.readFile(await file.path(), 'utf8')
      return { ...result, site, source: 'All', ...summarize(csv) }
    } finally { await file.delete() }
  } catch { return { ok: false, backend: 'ego', stage, actions } }
  finally { await task.finish({ keep: [] }) }
}

export function runViaEgo({ mode, site }) {
  const args = { mode, site, space: 'oc:bing-webmaster-' + randomUUID(), selector: SITE_SELECTOR }
  const input = [
    summarize,
    detectPageState,
    runEgoInner,
    `console.log(JSON.stringify(await runEgoInner(${JSON.stringify(args)})))`,
  ].join('\n')
  // ego lite 的 console.log 在部分版本写入标准错误流。只解析自己的结果行。
  const child = spawnSync('ego-browser', ['nodejs'], { input, encoding: 'utf8', timeout: 120000 })
  let result = { ok: false, backend: 'ego', stage: 'ego-runtime-or-cleanup', actions: [] }
  try {
    if (child.status === 0) {
      const line = (child.stdout + '\n' + child.stderr).trim().split('\n').find(l => l.startsWith('{"ok":'))
      if (line) result = JSON.parse(line)
    }
  } catch {}
  return result
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function pollUntil(fn, timeoutMs, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const v = fn()
      if (v) return v
    } catch { /* 导航中或上下文重建，继续轮询 */ }
    if (Date.now() >= deadline) return null
    await sleep(intervalMs)
  }
}

export async function runViaOpencli({ mode, site, opencliBin = process.env.OPENCLI_BIN || 'opencli' }) {
  // 会话名以字母结尾，遵守 opencli 会话法律（不以 3-6 位数字结尾）。
  const session = 'bing-wm-' + randomUUID().replace(/-/g, '').slice(0, 12) + 'x'
  const actions = []
  let stage = 'open'
  let opened = false

  const cli = (args, timeout = 45000) => execFileSync(
    opencliBin,
    ['browser', '--session', session, '--window', 'dedicated', ...args],
    { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const evalJson = (expr, timeout = 30000) => unwrapOpencliEval(cli(['eval', expr], timeout), { parseJson: true })
  const openUrl = (url) => {
    opened = true
    cli(['open', url], 60000)
  }
  const evalState = (mark) => evalJson(
    `((${detectPageState.toString()})(${JSON.stringify({ selector: SITE_SELECTOR, actions, mark })}))`,
  )

  try {
    openUrl('https://www.bing.com/webmasters/')
    for (;;) {
      stage = 'wait-after-' + (actions.at(-1) || 'open')
      const ready = await pollUntil(() => evalState(false), 25000, 500)
      if (!ready) throw Error()
      const s = mode === 'ensure' ? (evalState(true) || ready) : ready
      if (!s || actions.includes(s.type)) throw Error()
      if (s.type === 'dashboard') break
      stage = s.type
      if (!s.selector) throw Error()
      if (mode === 'check') return { ok: false, backend: 'opencli', stage: 'signed-out', actions }
      actions.push(s.type)
      cli(['click', s.selector], 30000)
      await sleep(800)
    }

    stage = 'site-list'
    const markedBtn = evalJson(`(()=>{
      const el = document.querySelector(${JSON.stringify(SITE_SELECTOR)});
      if (!el) return false;
      document.querySelectorAll('[data-rankup-bing-site-btn]').forEach(e=>e.removeAttribute('data-rankup-bing-site-btn'));
      el.setAttribute('data-rankup-bing-site-btn','1');
      return true;
    })()`)
    if (!markedBtn) throw Error()
    cli(['click', '[data-rankup-bing-site-btn="1"]'], 20000)
    const sites = await pollUntil(() => evalJson(`(()=>{
      const opts = [...document.querySelectorAll('a[role=option][href*="siteUrl="]')].filter(e=>e.getClientRects().length);
      if (!opts.length) return null;
      return opts.map(e=>{
        const url = new URL(e.href).searchParams.get('siteUrl');
        if (!/^https?:\\/\\/[a-z0-9.-]+\\/?$/i.test(url)) throw new Error('invalid');
        return url;
      });
    })()`), 15000, 400)
    if (!Array.isArray(sites) || !sites.length) throw Error()
    const result = { ok: true, backend: 'opencli', actions, siteCount: sites.length, sites }
    if (!site) return result

    const matches = sites.filter(u => new URL(u).hostname === site)
    if (matches.length !== 1) return { ...result, ok: false, stage: 'site-missing-or-ambiguous' }

    stage = 'performance'
    openUrl('https://www.bing.com/webmasters/searchperf?siteUrl=' + encodeURIComponent(matches[0]))
    const perfReady = await pollUntil(() => evalJson(`((({url,selector,site})=>
      location.origin === 'https://www.bing.com' && location.pathname === '/webmasters/searchperf'
      && new URL(location.href).searchParams.get('siteUrl') === url
      && Boolean(document.querySelector(selector)?.innerText.split('\\n').some(s=>s.trim().replace(/\\/$/,'')===site))
      && [...document.querySelectorAll('[aria-haspopup],[role=combobox]')].some(e=>/^(All|全部|所有)$/i.test(e.innerText.trim().split('\\n')[0]))
      && (document.querySelector('table tr')?.cells.length ?? 0) >= 29
    )(${JSON.stringify({ url: matches[0], selector: SITE_SELECTOR, site })}))`), 30000, 600)
    if (!perfReady) throw Error()

    stage = 'download'
    // 通过页内临时钩子捕获 Bing 前端生成的 CSV Blob，并在 finally 原样还原，不污染系统下载目录。
    const csv = evalJson(`(async()=>{
      const origURL = URL.createObjectURL;
      const origClick = HTMLAnchorElement.prototype.click;
      const blobs = [];
      const urlWrap = function(b){ blobs.push(b); return 'blob:rankup-bing-' + blobs.length; };
      const clickWrap = function(){};
      try {
        URL.createObjectURL = urlWrap;
        HTMLAnchorElement.prototype.click = clickWrap;
        const btn = document.querySelector('button[aria-label="Download"],button[aria-label="下载"]');
        if (!btn) return null;
        btn.click();
        const deadline = Date.now() + 10000;
        while (!blobs.length && Date.now() < deadline) await new Promise(r=>setTimeout(r, 100));
        if (!blobs.length) return null;
        return await blobs[0].text();
      } finally {
        if (URL.createObjectURL === urlWrap) URL.createObjectURL = origURL;
        if (HTMLAnchorElement.prototype.click === clickWrap) HTMLAnchorElement.prototype.click = origClick;
      }
    })()`, 25000)
    if (typeof csv !== 'string' || !csv.trim()) throw Error()

    stage = 'daily-csv'
    return { ...result, site, source: 'All', ...summarize(csv) }
  } catch {
    return { ok: false, backend: 'opencli', stage, actions }
  } finally {
    if (opened) {
      try { cli(['close'], 15000) } catch { /* 会话已关 */ }
    }
  }
}

export async function ensureBingLogin({ mode, site, backend = 'auto' }, deps = {}) {
  const egoFn = deps.runViaEgo ?? runViaEgo
  const opencliFn = deps.runViaOpencli ?? runViaOpencli

  if (backend === 'opencli') return opencliFn({ mode, site })
  const egoResult = await egoFn({ mode, site })
  if (egoResult.ok || !shouldFallbackToOpencli(egoResult, backend)) return egoResult

  const ocResult = await opencliFn({ mode, site })
  return { ...ocResult, fallbackFrom: 'ego', fallbackReason: egoResult.stage }
}

function invokedAsEntry() {
  if (!process.argv[1]) return false
  try {
    const entry = realpathSync(resolve(process.argv[1]))
    const self = realpathSync(fileURLToPath(import.meta.url))
    return entry === self || basename(entry) === 'bing-import-from-gsc.mjs'
  } catch {
    return false
  }
}

if (invokedAsEntry()) {
  const parsed = parseCliArgs(process.argv.slice(2))
  if (parsed.help) {
    console.log(usage())
    process.exit(0)
  }
  if (parsed.error) {
    console.error(usage())
    process.exit(2)
  }
  const result = await ensureBingLogin(parsed)
  console.log(JSON.stringify(result))
  if (!result.ok) process.exitCode = 1
}
