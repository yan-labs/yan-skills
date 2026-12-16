#!/usr/bin/env node
/**
 * 从 GSC 账号里移除一个「未验证」资源（验证已失效、界面提示 Oops, you don't have access 的那种）。
 * 用途：域名退役时清理 GSC 里残留的 siteUnverifiedUser 资源（gsc-api.mjs sites 里 permissionLevel=siteUnverifiedUser）。
 *   已验证资源不走这条路（那是 设置 → 移除资源，这里不处理）。
 * 用法：node scripts/gsc-remove-property.mjs sc-domain:example.com [--confirm]
 *   不带 --confirm：只演练，走到确认弹窗就点「取消」，什么都不删。
 *   带 --confirm：点「REMOVE」并回读「removed successfully」。
 * 登录态依赖：opencli 真实 Chrome 已登录目标 Google 账号（ego 默认空间未登录 GSC）；必须 --window foreground，
 *   dedicated/background 窗口下 click 会报 "Native input requires a visible browser page"。
 * 已知坑：界面是英文（hl=en 强制）；按钮文字为 VERIFY YOUR OWNERSHIP → REMOVE PROPERTY → REMOVE。
 * 验证日期：2026-12-16（jjjl.lol、bettercallsaul.store 两次真删成功；演练模式另测）。
 * 退出码：0 成功（或演练走通）；1 流程失败；2 参数错误。
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'

const [property, ...rest] = process.argv.slice(2)
const confirm = rest.includes('--confirm')
if (!property || !/^(sc-domain:[a-z0-9.-]+|https?:\/\/[^/\s]+\/)$/i.test(property) || rest.some(a => a !== '--confirm')) {
  console.error('用法：node gsc-remove-property.mjs sc-domain:example.com [--confirm]')
  process.exit(2)
}
const session = `gsc-rmprop-${randomBytes(3).toString('hex')}z`
const oc = (...args) => {
  try { return execFileSync('opencli', ['browser', '--session', session, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90000 }) }
  catch (e) { return (e.stdout || '') + (e.stderr || '') }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const json = s => { const i = s.indexOf('{'); try { return JSON.parse(s.slice(i)) } catch { return null } }
const pageText = () => { const d = json(oc('eval', '(()=>document.body.innerText.replace(/\\n/g," | "))()')); return String(d?.data ?? '') }
function ref(name, exact) {
  const d = json(oc('find', '--name', name))
  const hits = (d?.data?.entries || []).filter(e => e.visible && (exact ? e.text.trim().toUpperCase() === name.toUpperCase() : e.text.trim().toUpperCase().startsWith(name.toUpperCase())))
  return hits.at(-1)?.ref
}
let ok = false
try {
  const orig = encodeURIComponent(`/search-console/settings?resource_id=${property}&hl=en`)
  oc('--window', 'foreground', 'open', `https://search.google.com/search-console/not-verified?original_url=${orig}&original_resource_id=${encodeURIComponent(property)}&hl=en`)
  await sleep(7000)
  if (!/don't have access to this property/i.test(pageText())) throw new Error('不是「未验证资源」页面（可能已验证或不在账号里），不处理')
  const verify = ref('Verify your ownership'); if (!verify) throw new Error('找不到 VERIFY YOUR OWNERSHIP')
  oc('click', String(verify)); await sleep(5000)
  const rm = ref('REMOVE PROPERTY'); if (!rm) throw new Error('找不到 REMOVE PROPERTY')
  oc('click', String(rm)); await sleep(4000)
  const bare = property.replace(/^sc-domain:/, '').replace(/^https?:\/\//, '').replace(/\/$/, '')
  if (!pageText().includes(`remove ${bare} from your account`)) throw new Error('确认弹窗里的域名与目标不一致，中止')
  if (!confirm) { const c = ref('CANCEL', true); if (c) oc('click', String(c)); console.log(JSON.stringify({ property, dryRun: true, dialog: 'ok' })); ok = true }
  else {
    const r = ref('REMOVE', true); if (!r) throw new Error('找不到 REMOVE')
    oc('click', String(r)); await sleep(5000)
    if (!/removed successfully/i.test(pageText())) throw new Error('没读到 removed successfully')
    console.log(JSON.stringify({ property, removed: true })); ok = true
  }
} catch (e) { console.error(String(e.message || e)) }
finally { oc('close') }
process.exit(ok ? 0 : 1)
