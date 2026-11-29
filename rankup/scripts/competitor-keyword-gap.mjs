#!/usr/bin/env node
/**
 * competitor-keyword-gap.mjs — 竞品有、我们没有的词（零网络配额，只读本地取数文件 + 我方 sitemap）。
 *
 * 输入（都是已有脚本的产物，不在这里重新取数）：
 *   --ours <域名>            抓 https://<域名>/sitemap.xml，用 URL slug 词判断"我们已有页面"
 *   --gsc <performance.json> 可选，gsc-export.mjs 的产物；我方已有展示的查询视为已覆盖
 *   --gefei <f1,f2>          哥飞 `webcafe.mjs site_keywords --json` 的产物（items[]）
 *   --semrush <f1,f2>        backlink `semrush-report.mjs --report organic-positions` 的产物（parsed.rows[]）
 *   --exclude <正则>         排除品牌词/不做的题材（不区分大小写，匹配词与竞品 URL 路径，不含域名），例如 'brand-a|brand-b|nsfw'
 *   --min-volume <n>         默认 100
 *   --per-page <n>           每个竞品落地页最多保留 n 个词（默认 2），避免一页的长尾刷屏
 *   --top <n>                默认 40
 *   --out <file.md>          另存 Markdown；stdout 总是打印
 * 判定"已覆盖"：GSC 查询完全相同；或关键词去掉通用词（ai/video/generator/free…）后剩下的
 * 主题词全部出现在我方某个 URL 的 slug 里。这是粗判：同义词（kiss/kissing）按词干前 4 字母比较，
 * 不认识的同义改写会被当成缺口，结论前要人眼过一遍。
 * 排序分 = volume / (kd + 10)，kd 缺失按 30 计。两源同词取最大量、最小 KD，竞品页全部列出。
 * 验证：2026-11-13，一个自有站对四个竞品站。
 */
import { readFileSync, writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
const opt = {}
for (let i = 0; i < args.length; i++) {
  if (!args[i].startsWith('--') || args[i + 1] === undefined) throw new Error(`参数错误：${args[i]}（用法见文件头注释）`)
  opt[args[i].slice(2)] = args[++i]
}
if (!opt.ours) throw new Error('必须提供 --ours <域名>')
const list = (s) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : [])
const minVol = Number(opt['min-volume'] ?? 100)
const perPage = Number(opt['per-page'] ?? 2)
const top = Number(opt.top ?? 40)
const exclude = opt.exclude ? new RegExp(opt.exclude, 'i') : null
const GENERIC = new Set('ai a i the and to of for in on with from your my me video videos generator generators maker make create creator free online app effect effects trend trends template templates filter tool tools best photo photos image picture pic gif clip clips how no sign up unlimited'.split(' '))
const stem = (w) => w.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 4)
const topicWords = (kw) => kw.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !GENERIC.has(w))

const res = await fetch(`https://${opt.ours}/sitemap.xml`)
if (!res.ok) throw new Error(`sitemap ${res.status}`)
const slugs = [...(await res.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname.split('/').filter(Boolean).join('-'))
const slugStems = slugs.map((s) => new Set(s.split(/[^a-z0-9]+/i).map(stem)))
const gscQueries = new Set()
if (opt.gsc) {
  const g = JSON.parse(readFileSync(opt.gsc, 'utf8'))
  const tables = Array.isArray(g.items) ? g.items : Object.values(g).flat().filter((x) => x && x.rows)
  for (const t of tables) if (/quer/i.test(t.label || '')) for (const r of t.rows) gscQueries.add(String(r[0]).toLowerCase())
}
const covered = (kw) => {
  if (gscQueries.has(kw)) return 'gsc'
  const words = topicWords(kw)
  if (!words.length) return 'generic'
  return slugStems.some((set) => words.every((w) => set.has(stem(w)))) ? 'page' : null
}

const rows = new Map()
const add = (src, domain, r) => {
  const kw = String(r.keyword || '').toLowerCase().trim()
  const vol = Number(r.volume) || 0
  const path = String(r.url || '').replace(/^https?:\/\/[^/]+/, '')
  if (!kw || vol < minVol || (exclude && (exclude.test(kw) || exclude.test(path)))) return
  const cur = rows.get(kw) || { kw, vol: 0, kd: null, pages: new Map(), src: new Set() }
  cur.vol = Math.max(cur.vol, vol)
  const kd = Number.isFinite(Number(r.kd)) && r.kd !== null ? Number(r.kd) : null
  if (kd !== null) cur.kd = cur.kd === null ? kd : Math.min(cur.kd, kd)
  const url = String(r.url || '').replace(/^https?:\/\/(www\.)?/, '')
  if (url) cur.pages.set(url, Math.min(cur.pages.get(url) ?? 999, Number(r.position) || 999))
  cur.src.add(src)
  rows.set(kw, cur)
}
for (const f of list(opt.gefei)) {
  const d = JSON.parse(readFileSync(f, 'utf8'))
  for (const r of d.items || []) add('gefei', d.target, r)
}
for (const f of list(opt.semrush)) {
  const d = JSON.parse(readFileSync(f, 'utf8'))
  for (const r of d.parsed?.rows || []) add('semrush', d.target, r)
}

const perPageCount = new Map()
const out = []
for (const r of [...rows.values()].map((r) => ({ ...r, why: covered(r.kw), score: r.vol / ((r.kd ?? 30) + 10) })).sort((a, b) => b.score - a.score)) {
  if (r.why) continue
  const best = [...r.pages.entries()].sort((a, b) => a[1] - b[1])[0]
  const key = best ? best[0] : r.kw
  if ((perPageCount.get(key) || 0) >= perPage) continue
  perPageCount.set(key, (perPageCount.get(key) || 0) + 1)
  out.push(r)
  if (out.length >= top) break
}
const md = [
  `# 关键词缺口：${opt.ours}`,
  '',
  `- 我方 sitemap URL ${slugs.length} 个；GSC 查询 ${gscQueries.size} 个；候选词 ${rows.size} 个（量 ≥ ${minVol}）`,
  '',
  '| # | 词 | 月量 | KD | 竞品页（排名） | 来源 |',
  '|---|---|---|---|---|---|',
  ...out.map((r, i) => `| ${i + 1} | ${r.kw} | ${r.vol} | ${r.kd ?? '?'} | ${[...r.pages.entries()].map(([u, p]) => `${u} (${p})`).join('<br>')} | ${[...r.src].join('+')} |`),
]
console.log(md.join('\n'))
if (opt.out) writeFileSync(opt.out, md.join('\n') + '\n')
