#!/usr/bin/env node
// Bing Webmaster 登录和取数，2026-12-13 在 ego Default 实测。
// check 只检查登录，ensure 可用已登录的 Google 账号恢复。账号不唯一或遇安全验证时停止。
// 退出码 0 表示成功，1 表示未登录或取数失败（见 stage），2 表示参数错误。
// node bing-ensure-login.mjs check|ensure [--site example.com]
// 登录成功后列出站点。指定域名时按全部来源汇总最新 28 个连续报告日，不导入网站或提交地图。
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

function summarize(csv) {
  // Bing 的每日导出为带引号的 CSV。只接受日期、点击、展示的确定列顺序。
  const [header, ...lines] = csv.replace(/^\uFEFF/, '').trim().split(/\r?\n/)
  if (!/^"(Date|日期)","(Clicks|点击次数|点击量)","(Impressions|展示次数|展示量|展现次数)"/i.test(header)) throw Error()
  const days = lines.map(line => {
    const m = /^"(\d{1,4})[/-](\d{1,2})[/-](\d{1,4})(?: [^"]*)?","(\d+)","(\d+)"(?:,|$)/.exec(line)
    if (!m) throw Error()
    const [a,b,c,clicks,impressions] = m.slice(1).map(Number)
    const [year,month,day] = a > 999 ? [a,b,c] : [c,a,b]
    const time = Date.UTC(year,month-1,day)
    const date = new Date(time).toISOString().slice(0,10)
    if (year < 2000 || date !== [year,month,day].map(n=>String(n).padStart(2,'0')).join('-')) throw Error()
    return {date,time,clicks,impressions}
  }).sort((a,b)=>a.time-b.time).slice(-28)
  if (days.length !== 28 || days.some((d,i)=>i && d.time-days[i-1].time !== 86400000)) throw Error()
  const sum = key => days.reduce((n,d)=>n+d[key],0)
  return {from:days[0].date,to:days.at(-1).date,days:28,clicks:sum('clicks'),impressions:sum('impressions')}
}

async function run({mode,site,space}) {
  const task = await taskSpace(space,{profileId:'Default'})
  let page
  const selector = 'button[aria-label="Select website"],button[aria-label="Select site"],button[aria-label="选择网站"]'
  const actions = []
  let stage = 'open'
  // 只标记本次要点击的控件，不回传账号、认证地址或网页正文。
  function state({selector, actions, mark}) {
    const text = document.body?.innerText || ''
    const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden'
    const controls = 'button,a,[role=button],.signInCard,[data-identifier]'
    const elements = [...document.querySelectorAll(controls)]
    const find = fn => elements.findIndex(e=>visible(e) && fn(e))
    const action = (type,index) => {
      if (actions.includes(type)) return
      const target = '[data-rankup-bing-action]'
      if (mark) {
        document.querySelectorAll(target).forEach(e=>e.removeAttribute('data-rankup-bing-action'))
        elements[index].setAttribute('data-rankup-bing-action',type)
      }
      return {type,selector:target}
    }
    if (location.protocol !== 'https:') return {type:'stop-origin'}
    if ([...document.querySelectorAll('input[type=password],input[autocomplete=one-time-code],iframe[src*="recaptcha"]')].some(visible)
      || /captcha|verify it.s you|passkey|two.step verification|验证码|身份验证|人机验证|通行密钥|两步验证/i.test(text)) return {type:'stop-verification'}
    if (location.hostname === 'accounts.google.com') {
      if (/\/challenge\//i.test(location.pathname)) return {type:'stop-verification'}
      if (document.querySelector('input[type=checkbox],[role=checkbox]') || /wants access|请求访问|要求存取|权限请求/i.test(text)) return {type:'stop-permissions'}
      if (!/\bbing\.com\b|Bing Webmaster/i.test(text)) return
      if (/Choose an account|Select an account|选择帐[户号]|选择账号|選擇帳戶/i.test(text)) {
        const choices = elements.filter(e=>e.matches('[data-identifier]') && visible(e) && !/signed out|已退出|已登出/i.test(e.innerText))
        if (choices.length > 1) return {type:'stop-ambiguous-account'}
        if (choices.length === 1) return action('account',elements.indexOf(choices[0]))
      }
      if (/signing back in|您正在重新登录|正在重新登入/i.test(text)) {
        const i = find(e=>e.matches('button') && /^(Continue|继续|繼續)$/i.test(e.innerText.trim()))
        if (i >= 0) return action('continue',i)
      } else if (/consent/.test(location.pathname) && text.trim()) return {type:'stop-permissions'}
      return
    }
    if (location.hostname !== 'www.bing.com' || !location.pathname.startsWith('/webmasters')) return {type:'stop-origin'}
    if (document.querySelector(selector) && visible(document.querySelector(selector))) return {type:'dashboard'}
    const google = find(e=>(e.matches('.signInCard') && e.querySelector('svg title')?.textContent === 'logo_google')
      || /^(Sign in with Google|Continue with Google|使用 Google 登录)$/i.test(e.innerText?.trim()))
    if (google >= 0) return action('google',google)
    const login = find(e=>/^(Sign in|Log in|登录|登入)$/i.test(e.innerText?.trim()))
    if (login >= 0) return action('login',login)
  }
  try {
    page = task.page('p1')
    await page.goto('https://www.bing.com/webmasters/')
    for (;;) {
      stage = 'wait-after-'+(actions.at(-1)||'open')
      const readState = async () => {
        await page.waitForFunction(state,{selector,actions},{timeout:25000})
        return page.evaluate(state,{selector,actions,mark:mode === 'ensure'})
      }
      // 自动回跳可能在读取时销毁文档。只重读，不重放点击。
      const s = await readState().catch(error=>{
        if (!/context.*destroyed|cannot find context|document.*changed/i.test(error.message)) throw error
        return readState()
      })
      if (!s || actions.includes(s.type)) throw Error()
      if (s.type === 'dashboard') break
      stage = s.type
      if (!s.selector) throw Error()
      if (mode === 'check') return {ok:false,stage:'signed-out'}
      actions.push(s.type)
      await page.click(s.selector,{label:'Bing sign in '+s.type})
    }
    stage = 'site-list'
    await page.click(selector,{label:'List Bing Webmaster sites'})
    await page.waitForSelector('a[role=option][href*="siteUrl="]',{state:'visible'})
    const sites = await page.evaluate(()=>[...document.querySelectorAll('a[role=option][href*="siteUrl="]')].map(e=>{
      const url = new URL(e.href).searchParams.get('siteUrl')
      if (!/^https?:\/\/[a-z0-9.-]+\/?$/i.test(url)) throw Error()
      return url
    }))
    if (!sites.length) throw Error()
    const result = {ok:true,actions,siteCount:sites.length,sites}
    if (!site) return result
    const matches = sites.filter(u=>new URL(u).hostname === site)
    if (matches.length !== 1) return {...result,ok:false,stage:'site-missing-or-ambiguous'}
    stage = 'performance'
    await page.goto('https://www.bing.com/webmasters/searchperf?siteUrl='+encodeURIComponent(matches[0]))
    await page.waitForFunction(({url,selector,site})=>
      location.origin === 'https://www.bing.com' && location.pathname === '/webmasters/searchperf'
      && new URL(location.href).searchParams.get('siteUrl') === url
      && document.querySelector(selector)?.innerText.split('\n').some(s=>s.trim().replace(/\/$/,'')===site)
      && [...document.querySelectorAll('[aria-haspopup],[role=combobox]')].some(e=>/^(All|全部|所有)$/i.test(e.innerText.trim().split('\n')[0]))
      && document.querySelector('table tr')?.cells.length >= 29,
      {url:matches[0],selector,site},{timeout:30000})
    stage = 'download'
    const [file] = await Promise.all([page.waitForEvent('download',{timeout:30000}),
      page.click('button[aria-label="Download"],button[aria-label="下载"]',{label:'Download daily search performance'})])
    try {
      stage = 'daily-csv'
      const fs = await import('node:fs/promises')
      const csv = await fs.readFile(await file.path(),'utf8')
      return {...result,site,source:'All',...summarize(csv)}
    } finally { await file.delete() }
  } catch { return {ok:false,stage,actions} }
  finally { await task.finish({keep:[]}) }
}

const [mode,flag,site,...extra] = process.argv.slice(2)
if (!['check','ensure'].includes(mode) || extra.length || (flag !== undefined &&
    (flag !== '--site' || !site || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(site)))) {
  console.error('node bing-ensure-login.mjs check|ensure [--site example.com]')
  process.exit(mode === '--help' ? 0 : 2)
}
const args = {mode,site,space:'oc:bing-webmaster-'+randomUUID()}
const input = summarize+'\n'+run+'\nconsole.log(JSON.stringify(await run('+JSON.stringify(args)+')))'
// ego lite 的 console.log 在部分版本写入标准错误流。只解析自己的结果行。
const child = spawnSync('ego-browser',['nodejs'],{input,encoding:'utf8'})
let result = {ok:false,stage:'ego-runtime-or-cleanup'}
try {
  if (child.status === 0) result = JSON.parse((child.stdout+ '\n' +child.stderr).trim().split('\n').find(line=>line.startsWith('{"ok":')))
} catch {}
console.log(JSON.stringify(result))
if (!result.ok) process.exitCode = 1
