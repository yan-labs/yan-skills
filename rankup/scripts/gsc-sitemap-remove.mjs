#!/usr/bin/env node
/**
 * gsc-sitemap-remove.mjs —— 在 Google Search Console 里移除「已提交的站点地图」条目（只删提交记录，
 * 不影响已收录页面；之后可重新提交）。驱动用户已登录的 Chrome（opencli），界面按中文版写，
 * 同时兼容英文按钮文案。给 webmaster-sitemap.mjs（只有 status/submit）补上缺的删除。
 *
 * 用法：
 *   node gsc-sitemap-remove.mjs --property sc-domain:example.com <sitemap网址...>
 *   node gsc-sitemap-remove.mjs --property sc-domain:example.com --dry-run <sitemap网址...>
 *
 * 流程（每条）：打开 info-drilldown 详情页 → 点「更多选项」→ 点「移除站点地图」菜单项 →
 * 在确认框里点「移除」→ 回到列表页读回，确认该条已不在。任何一步找不到元素就停下报错，不猜。
 * 注意：菜单项和确认键必须真点击（CDP），页面内 el.click() 不触发 GSC 的处理器；
 * 所以先用 eval 给目标元素打 data-fb-click 标记，再用 opencli click 点标记。
 */
import { execFileSync } from "node:child_process"

const args = process.argv.slice(2)
const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined }
const dry = args.includes("--dry-run")
const property = flag("--property")
const urls = args.filter((a, i) => a.startsWith("http") && args[i - 1] !== "--property")
if (!property || !urls.length) { console.error("用法：--property <资源ID> [--dry-run] <sitemap网址...>"); process.exit(2) }
const session = `gsc-sitemap-remove-${process.pid}`
const oc = (...a) => execFileSync("opencli", ["browser", "--session", session, "--window", "foreground", ...a], { encoding: "utf8", timeout: 60000 })
const ev = (js) => { const r = JSON.parse(oc("eval", js)); if (!r.ok) throw new Error("eval 失败：" + JSON.stringify(r)); return r.data }
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000))
const listUrl = `https://search.google.com/search-console/sitemaps?resource_id=${encodeURIComponent(property)}`
const stamp = (selector, texts, { visible = true } = {}) => ev(`(()=>{const want=${JSON.stringify(texts)};const c=[...document.querySelectorAll(${JSON.stringify(selector)})].filter(e=>(!${visible}||e.offsetParent!==null)&&want.includes(e.innerText.trim()));c.forEach((e,i)=>e.setAttribute("data-fb-click",String(i)));return c.length})()`)
const clickStamp = () => { const r = JSON.parse(oc("click", '[data-fb-click="0"]')); if (!r.ok) throw new Error("click 失败：" + JSON.stringify(r)) }

function listed() {
  oc("open", listUrl); return sleep(6).then(() => ev(`JSON.stringify([...document.querySelectorAll("tr[data-rowid]")].map(r=>r.getAttribute("data-rowid")))`)).then(JSON.parse)
}

try {
  let before = await listed()
  console.log("当前已提交：", before.length, "条")
  for (const u of urls) {
    if (!before.includes(u)) { console.log("跳过（本来就不在列表）：", u); continue }
    if (dry) { console.log("[dry-run] 会移除：", u); continue }
    oc("open", `https://search.google.com/search-console/sitemaps/info-drilldown?resource_id=${encodeURIComponent(property).replace(/%3A/g, ":")}&sitemap=${encodeURIComponent(u)}`)
    await sleep(5)
    oc("click", '[aria-label="更多选项…"], [aria-label="More options…"], [aria-label="More options"]')
    await sleep(1.5)
    if (stamp("div[jsname=MO6BM]", ["移除站点地图", "Remove sitemap"]) !== 1) throw new Error("没找到唯一的「移除站点地图」菜单项：" + u)
    clickStamp(); await sleep(2)
    if (stamp("button,[role=button]", ["移除", "Remove"]) < 1) throw new Error("没找到确认框里的「移除」键：" + u)
    clickStamp(); await sleep(4)
    console.log("已点移除：", u)
  }
  if (!dry) {
    const after = await listed()
    const left = urls.filter((u) => after.includes(u))
    console.log("读回，剩余已提交：", after.length, "条；未删掉：", left.length ? left.join(" ") : "无")
    if (left.length) process.exitCode = 1
  }
} finally {
  try { oc("close") } catch {}
}
