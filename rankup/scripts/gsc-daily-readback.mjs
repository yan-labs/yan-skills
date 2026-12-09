#!/usr/bin/env node
/**
 * 只读：GSC 效果报告的“按日”表 + 汇总卡（总点击/展示/CTR/平均排名），可带上一周期对比。已登录 Chrome + opencli。
 * 用法：node gsc-daily-readback.mjs --property sc-domain:example.com --days 28 [--compare] --out <目录> [--session 名]
 * 输出：<out>/gsc-daily-<days>d.json（totals + 每日行 {date,clicks,impressions,ctr,position}），stdout 摘要。
 * 补 gsc-export.mjs 的缺口：它不读按日趋势，且 compare 子表在中文界面报“未确认 query 维度表头”。
 * 已知坑（2026-12-02 验证）：
 *  - URL 参数 breakdown=date 直接给按日表；compare_date=PREV 时汇总卡变成“过去 28 天/先前 28 天”两个值。
 *  - GSC 数据滞后约 2 天，最后一行不是今天；站点首次出现数据之前的日期没有行（不是 0）。
 *  - 每日表在界面 extract 中每个值是独立块：日期、点击、展示、点击率、排名；无数据日显示“—”。
 *  - 兼容 OpenCLI 2.0 JSON 信封（{ok,data}）及分块 extract（next_start_char），并保留会话占用检查。
 * 验证日期：2026-12-02。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listOpencliSessions, unwrapOpencliJson } from './gsc-export.mjs'

const MAX_EXTRACT_CHUNKS = 8

export function parseDailyDate(token) {
  const s = String(token ?? '').trim()
  let m = /(\d{4})年(\d{1,2})月(\d{1,2})日/.exec(s)
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`
  m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s)
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(s)
  if (m) {
    const year = m[3].length === 2 ? `20${m[3]}` : m[3]
    return `${year}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`
  }
  return null
}

export function parseDailyContent(content, { compare = false } = {}) {
  const c = String(content ?? '')
  const grab = (labels) => {
    for (const label of labels) {
      const i = c.indexOf(label)
      if (i < 0) continue
      const seg = c.slice(i + label.length, i + label.length + 400).split(/\n{2,}/).map((s) => s.trim()).filter(Boolean)
      return compare ? { current: seg[0] ?? null, previous: seg[2] ?? null } : (seg[0] ?? null)
    }
    return null
  }
  const totals = {
    clicks: grab(['总点击次数', 'Total clicks']),
    impressions: grab(['总曝光次数', 'Total impressions']),
    ctr: grab(['平均点击率', 'Average CTR']),
    position: grab(['平均排名', 'Average position']),
  }
  const anchors = [
    '点击次数\n\n展示\n\n点击率\n\n排名\n\n',
    'Clicks\n\nImpressions\n\nCTR\n\nPosition\n\n',
  ]
  let head = -1
  let anchorLen = 0
  for (const anchor of anchors) {
    const idx = c.lastIndexOf(anchor)
    if (idx > head) {
      head = idx
      anchorLen = anchor.length
    }
  }
  const rows = []
  if (head >= 0) {
    const afterHead = head + anchorLen
    const endCandidates = ['每页行数', 'Rows per page', 'Google Search Console']
      .map((marker) => c.indexOf(marker, afterHead))
      .filter((idx) => idx >= 0)
    const end = endCandidates.length ? Math.min(...endCandidates) : c.length
    const body = c.slice(afterHead, end).split(/\n{2,}/).map((s) => s.trim()).filter(Boolean)
    for (let i = 0; i + 4 < body.length; i += 5) {
      const date = parseDailyDate(body[i])
      if (!date) continue
      rows.push({ date, clicks: body[i + 1], impressions: body[i + 2], ctr: body[i + 3], position: body[i + 4] })
    }
  }
  let note
  let error
  if (/(?:表格已被忽略|Table was omitted)/i.test(c)) {
    note = '界面提示“表格已被忽略，因为它不含任何其他信息”：对比周期无数据，没有按日行'
  } else if (!rows.length && /(?:无数据|No data|没有可显示的数据|Nothing to show)/i.test(c)) {
    note = 'GSC 当前时间范围无按日数据'
  } else if (!rows.length) {
    error = '未解析到按日行（界面改版或未加载完）'
  }
  return { totals, rows, ...(note ? { note } : {}), ...(error ? { error } : {}) }
}

export function isDailyPageReady(content) {
  const c = String(content ?? '')
  const hasReportMeta = /(?:上次更新日期|Last update|无数据|No data|表格已被忽略|Table was omitted)/i.test(c)
  const hasTableOrEmpty = /(?:每页行数|Rows per page|表格已被忽略|Table was omitted|无数据|No data|没有可显示的数据|Nothing to show)/i.test(c)
  return hasReportMeta && hasTableOrEmpty
}

function main(args = process.argv.slice(2)) {
  const opt = { compare: false }
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--help' || args[i] === '-h') {
      console.log('用法：node gsc-daily-readback.mjs --property <GSC资源> [--days 28] [--compare] --out <目录> [--session 名]')
      process.exit(0)
    }
    if (args[i] === '--compare') { opt.compare = true; continue }
    if (!args[i].startsWith('--') || args[i + 1] === undefined) throw new Error(`参数错误：${args[i]}`)
    opt[args[i].slice(2)] = args[++i]
  }
  for (const k of ['property', 'out']) if (!opt[k]) throw new Error(`缺少 --${k}`)
  const days = Number(opt.days || 28)
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw new Error('--days 必须是 1~3650 的整数')
  const session = opt.session || `gsc-daily-p${process.pid}-${Math.random().toString(36).slice(2, 6)}x`
  const out = resolve(opt.out)
  mkdirSync(out, { recursive: true })
  const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  const cli = (...a) => {
    const r = spawnSync('opencli', ['browser', '--session', session, '--window', 'dedicated', ...a], { encoding: 'utf8', timeout: 120000, maxBuffer: 20 * 1024 * 1024 })
    if (r.error || r.status !== 0) {
      throw new Error(`opencli ${a[0]} 失败：${(r.error?.message || r.stderr || r.stdout || `退出码 ${r.status}`).trim().slice(0, 400)}`)
    }
    return r.stdout.trim()
  }
  const cliJson = (...a) => unwrapOpencliJson(cli(...a), `opencli ${a[0]}`)
  const extractPage = () => {
    const first = cliJson('extract')
    if (!first || typeof first !== 'object') throw new Error('opencli extract 未返回页面对象')
    let content = String(first.content ?? '')
    let next = first.next_start_char
    for (let i = 0; i < MAX_EXTRACT_CHUNKS && typeof next === 'number' && next > 0; i++) {
      const chunk = cliJson('extract', '--start', String(next))
      if (!chunk || typeof chunk !== 'object' || !chunk.content) break
      content += chunk.content
      if (chunk.next_start_char === next) break
      next = chunk.next_start_char
    }
    return { ...first, content }
  }

  const activeSessions = listOpencliSessions()
  if (activeSessions.some((x) => x.session === session)) throw new Error(`会话名已被占用：${session}`)

  const url = `https://search.google.com/search-console/performance/search-analytics?resource_id=${encodeURIComponent(opt.property)}&num_of_days=${days}${opt.compare ? '&compare_date=PREV' : ''}&metrics=CLICKS%2CIMPRESSIONS%2CCTR%2CPOSITION&num_of_rows=500&breakdown=date`
  const result = { property: opt.property, days, compare: opt.compare, capturedAt: new Date().toISOString() }
  let opened = false
  try {
    opened = true
    try { cliJson('open', url) } catch (e) {
      if (!e.message.includes('Navigation rejected')) throw e
    }
    let page = null
    for (let n = 0; n < 14; n++) {
      pause(n ? 1000 : 1500)
      const data = extractPage()
      if (data.url?.includes('accounts.google.com')) throw new Error('GSC 登录态不可用')
      if (data.url && !data.url.includes('search.google.com/search-console')) throw new Error(`页面跳转到非 GSC：${data.url}`)
      page = data
      if (isDailyPageReady(data.content)) break
    }
    if (!page) throw new Error('未能读取 GSC 按日报告页面')
    const parsed = parseDailyContent(page.content, { compare: opt.compare })
    result.totals = parsed.totals
    result.rows = parsed.rows
    if (parsed.note) result.note = parsed.note
    if (parsed.error) result.error = parsed.error
  } catch (e) {
    result.error = String(e.message || e)
  } finally {
    if (opened) {
      try { cli('close') } catch (e) { console.error(`会话释放失败：${e.message}`); process.exitCode = 1 }
    }
  }
  writeFileSync(`${out}/gsc-daily-${days}d${opt.compare ? '-compare' : ''}.json`, JSON.stringify(result, null, 2))
  console.log(JSON.stringify({ totals: result.totals, rows: result.rows?.length, first: result.rows?.at(-1)?.date, last: result.rows?.[0]?.date, note: result.note, error: result.error }))
  if (result.error) process.exit(2)
}

function isMain() {
  if (!process.argv[1]) return false
  try { return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
}

if (isMain()) main()
