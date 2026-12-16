#!/usr/bin/env node
/**
 * 从 Bing Webmaster Tools 账号里移除一个站点（站点切换器里每个站点的「More → Delete site」）。
 * 用途：域名退役时清理 Bing 里的资源（已验证或「Not verified」的都行）。
 * 用法：node scripts/bing-remove-site.mjs example.com [--confirm]
 *   不带 --confirm：只演练，走到确认弹窗、核对弹窗里的地址后点 Cancel，什么都不删。
 *   带 --confirm：点 Remove，然后重新打开站点切换器回读，确认该站点已不在列表里。
 * 登录态依赖：opencli 真实 Chrome 已登录 Bing Webmaster（ego 默认空间未登录）；必须 --window foreground，
 *   否则 click 报 "Native input requires a visible browser page"。
 * 已知坑（2026-12-16 实测）：
 *   - 同一账号被多个任务轮询时，页面会返回 {"Message":"...too many requests..."}（限流），需隔几分钟重试，这里直接报错退出。
 *   - 切换器里图标用私有区字符，读文本要先去掉 -；未验证站点显示为「example.com Not verified」。
 *   - 站点列表里每项有 .userSiteOptions button（More），菜单项文字为 Delete site / Verification code。
 * 验证日期：2026-12-16（bettercallsaul.store、jjjl.lol 两次真删成功；演练模式另测）。
 * 退出码：0 成功（或演练走通）；1 流程失败或被限流；2 参数错误。
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'

const [site, ...rest] = process.argv.slice(2)
const confirm = rest.includes('--confirm')
if (!site || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(site) || rest.some(a => a !== '--confirm')) {
  console.error('用法：node bing-remove-site.mjs example.com [--confirm]')
  process.exit(2)
}
const session = `bing-rmsite-${randomBytes(3).toString('hex')}z`
const oc = (...args) => {
  try { return execFileSync('opencli', ['browser', '--session', session, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90000 }) }
  catch (e) { return (e.stdout || '') + (e.stderr || '') }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const json = s => { const i = s.indexOf('{'); try { return JSON.parse(s.slice(i)) } catch { return null } }
const ev = js => json(oc('eval', js))?.data
const listSites = () => ev('(()=>{const lb=document.querySelector("[role=listbox]"); if(!lb) return null; return JSON.stringify([...lb.querySelectorAll("li")].map(l=>l.textContent.replace(/[\\uE000-\\uF8FF]/g,"").trim()))})()')
const openSelector = async () => { oc('click', 'button[aria-label="Select website"]'); await sleep(3000) }
const refOf = (name, exact) => {
  const d = json(oc('find', '--name', name))
  const hits = (d?.data?.entries || []).filter(e => e.visible && (exact ? e.text.trim() === name : e.text.trim().toLowerCase() === name.toLowerCase()))
  return hits.at(-1)?.ref
}
let ok = false
try {
  oc('--window', 'foreground', 'open', 'https://www.bing.com/webmasters/home')
  await sleep(10000)
  if (/too many requests/i.test(String(ev('(()=>document.body.innerText.slice(0,300))()') || ''))) throw new Error('Bing 限流（too many requests），稍后重试')
  await openSelector()
  const before = JSON.parse(listSites() || 'null')
  if (!before) throw new Error('打不开站点切换器')
  if (!before.some(n => n.toLowerCase().startsWith(site.toLowerCase()))) throw new Error(`Bing 账号里没有 ${site}，无需移除`)
  oc('click', `li:has(a[aria-label^="${site}"]) .userSiteOptions button`); await sleep(3000)
  const del = refOf('Delete site'); if (!del) throw new Error('找不到 Delete site 菜单项')
  oc('click', String(del)); await sleep(3000)
  const dlg = String(ev('(()=>{const d=document.querySelector("[role=dialog],[role=alertdialog],.ms-Dialog"); return d?d.innerText.replace(/\\n+/g," | "):""})()') || '')
  if (!dlg.includes(`https://${site.toLowerCase()}/`)) throw new Error(`确认弹窗里的地址与目标不一致，中止：${dlg}`)
  if (!confirm) {
    const c = refOf('Cancel'); if (c) oc('click', String(c))
    console.log(JSON.stringify({ site, dryRun: true, dialog: 'ok' })); ok = true
  } else {
    const r = refOf('Remove', true); if (!r) throw new Error('找不到 Remove')
    oc('click', String(r)); await sleep(8000)
    oc('open', 'https://www.bing.com/webmasters/home'); await sleep(10000)
    await openSelector()
    const after = JSON.parse(listSites() || '[]')
    if (after.some(n => n.toLowerCase().startsWith(site.toLowerCase()))) throw new Error('移除后列表里仍有该站点')
    console.log(JSON.stringify({ site, removed: true, sitesBefore: before.length, sitesAfter: after.length })); ok = true
  }
} catch (e) { console.error(String(e.message || e)) }
finally { oc('close') }
process.exit(ok ? 0 : 1)
