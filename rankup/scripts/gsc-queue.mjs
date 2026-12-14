#!/usr/bin/env node
/**
 * gsc-queue.mjs —— Google「请求编入索引」全机统一队列的命令行入口。
 *
 * 背景与保证见 `lib-gsc-queue.mjs` 文件头；用法与排错见 `references/search-platforms.md`
 * 「GSC 请求编入索引：全机统一队列」一节。这里只列命令。
 *
 * 用法：
 *   # 入队（带来源与优先级）；入队后顺带推进一轮消费（窗口没开就只入队）
 *   node gsc-queue.mjs add --property sc-domain:example.com --source <任务线名> --priority high \
 *       https://example.com/a https://example.com/b
 *   node gsc-queue.mjs add --property sc-domain:example.com --sitemap https://example.com/sitemap.xml
 *   node gsc-queue.mjs add --urls urls.txt            # 不给 --property 时按已验证资源自动推断
 *   node gsc-queue.mjs add --from-json items.json     # [{url, property?, priority?, source?, note?, recrawlBefore?}, ...]
 *   node gsc-queue.mjs add --property sc-domain:example.com --recrawl-before 2026-12-05T12:22:45Z https://example.com/a
 *
 *   # 消费一轮（窗口开着才会碰浏览器；先 inspect，已收录的出队不占额度）
 *   node gsc-queue.mjs drain [--dry-run] [--max N] [--no-inspect]
 *
 *   # 一条命令看全貌：队列内容、今日已用额度、下个窗口何时开
 *   node gsc-queue.mjs status [--json] [--rows 30]
 *
 *   node gsc-queue.mjs remove <url...>          # 从队列拿掉
 *   node gsc-queue.mjs retry <url...>           # failed 的重新入队（清空失败次数）
 *   node gsc-queue.mjs record --url <u> --at <ISO时间> [--property p] [--source s]   # 补记队列之外已经提交成功的一条（占额度）
 *   node gsc-queue.mjs import-state <旧状态文件...>   # 把老 --state 文件里近期 requested 的记录补进账本与去重历史
 *   node gsc-queue.mjs set-limit <n>            # 滚动 24 小时内最多提交几条（缺省 6）
 *
 * add 的标志：
 *   --property <id>     站点资源（`sc-domain:example.com` 或 `https://example.com/`）。不给则按已验证资源推断。
 *   --source <名>       来源（哪条任务线），缺省取环境变量 GSC_QUEUE_SOURCE，再缺省 unknown
 *   --priority <p>      urgent(90) / high(70) / normal(50，缺省) / low(30) 或 0–100 数字；同一地址重复入队取较大值
 *   --note <文字>       备注
 *   --recrawl-before <ISO>  已收录但上次抓取时间早于该 ISO 时间（如改版发布时间）时仍排队请求重抓
 *   --resubmit          已请求/已收录的地址也重新入队（会占额度，慎用）
 *   --no-drain          只入队，不顺带消费
 *   --no-inspect        消费时不做 API 预查（只用浏览器侧核对）
 *
 * 退出码：status/add 成功 0；drain 有失败 1；drain 因额度/闸门/别的消费者在跑而没处理完 2；其余 0。
 *
 * 环境变量：GSC_QUEUE_DIR（队列目录）、GSC_QUEUE_TMP（临时目录，缺省 /tmp/gsc-queue）、
 * GSC_QUEUE_DAILY_LIMIT（覆盖每日上限）、GSC_QUEUE_SOURCE（缺省来源）。
 */
import { readFileSync, existsSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  queueDir, enqueue, withState, loadState, drainReal, queueSnapshot, renderStatus, explainStop, fmtLocal, fmtRel,
  recordSubmission, importLegacyState, resolveProperty, normalizeUrl, windowStats, DEFAULTS,
} from "./lib-gsc-queue.mjs"

const VALUE_FLAGS = new Set(["property", "source", "priority", "note", "recrawl-before", "urls", "from-json", "sitemap", "max", "rows", "url", "at"])
const BOOL_FLAGS = new Set(["resubmit", "no-drain", "no-inspect", "dry-run", "json", "help"])

export function parseCli(argv) {
  const o = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "-h") { o.help = true; continue }
    if (a.startsWith("--")) {
      const name = a.slice(2)
      if (BOOL_FLAGS.has(name)) { o[name] = true; continue }
      if (VALUE_FLAGS.has(name)) {
        if (argv[i + 1] === undefined) throw new Error(`--${name} 缺少取值`)
        o[name] = argv[++i]; continue
      }
      throw new Error(`未知参数：${a}`)
    }
    o._.push(a)
  }
  return o
}

function usage() {
  return `用法：node gsc-queue.mjs <add|drain|status|remove|retry|record|import-state|set-limit> [选项]
详见本文件头注释与 references/search-platforms.md。`
}

function readLines(path) {
  if (!existsSync(path)) throw new Error(`文件不存在：${path}`)
  return readFileSync(path, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
}

async function siteUrlsFromApi() {
  const gsc = await import("./gsc-api.mjs")
  const client = gsc.createAuthClient(gsc.loadCredential(gsc.resolveCredentialPath()))
  const res = await gsc.listSites(client, { verifiedOnly: true })
  return res.sites.map((s) => s.siteUrl)
}

async function gatherItems(o) {
  const items = []
  for (const u of o._.slice(1)) items.push({ url: u })
  if (o.urls) for (const u of readLines(o.urls)) items.push({ url: u })
  if (o["from-json"]) {
    const raw = o["from-json"] === "-" ? readFileSync(0, "utf8") : readFileSync(o["from-json"], "utf8")
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) throw new Error("--from-json 必须是数组")
    for (const it of arr) items.push(typeof it === "string" ? { url: it } : it)
  }
  if (o.sitemap) {
    const { collectSitemapUrls } = await import("./gsc-request-indexing.mjs")
    const { urls } = await collectSitemapUrls(o.sitemap, { log: () => {} })
    for (const u of urls) items.push({ url: u })
  }
  return items
}

export async function cmdAdd(o, { dir = queueDir(), log = console.log, deps = {} } = {}) {
  const items = await gatherItems(o)
  if (!items.length) throw new Error("add 至少要给一个地址（位置参数 / --urls / --from-json / --sitemap）")
  const needProp = items.some((i) => !i.property) && !o.property
  if (needProp) {
    const sites = await (deps.siteUrls ?? siteUrlsFromApi)()
    for (const it of items) {
      if (!it.property) {
        let url; try { url = normalizeUrl(it.url) } catch { continue }
        const p = resolveProperty(url, sites)
        if (p) it.property = p
      }
    }
  }
  const source = o.source ?? process.env.GSC_QUEUE_SOURCE ?? "unknown"
  const results = await enqueue(dir, items, {
    property: o.property, source, priority: o.priority, note: o.note,
    recrawlBefore: o["recrawl-before"], resubmit: o.resubmit,
  })
  const by = {}
  for (const r of results) (by[r.action] ??= []).push(r)
  log(`入队结果：新增 ${by.added?.length ?? 0}，合并到已有待办 ${by.merged?.length ?? 0}，重新入队 ${by.requeued?.length ?? 0}，跳过 ${by.skipped?.length ?? 0}，出错 ${by.error?.length ?? 0}`)
  for (const r of by.skipped ?? []) log(`  跳过 ${r.url}（${r.reason === "requested-recently" ? "近期已请求过" : "刚确认已收录"}${r.at ? `，${fmtLocal(Date.parse(r.at))}` : ""}）`)
  for (const r of by.error ?? []) log(`  出错 ${r.url}：${r.reason}`)
  return results
}

export function stopExitCode(summary, pendingLeft) {
  if (summary.failed.length || summary.stopReason === "session-unavailable") return 1
  if (summary.status === "busy") return 2
  if (pendingLeft && ["window-full", "blocked:quota", "blocked:service-error", "quota", "service-error", "max-requests", "driver-crash", "driver-no-result"].includes(summary.stopReason)) return 2
  return 0
}

export async function cmdDrain(o, { dir = queueDir(), log = console.log, drainFn = drainReal } = {}) {
  const summary = await drainFn({ dir, log, noInspect: Boolean(o["no-inspect"]), dryRun: Boolean(o["dry-run"]), maxRequests: o.max ? Number(o.max) : undefined })
  const t = Date.now()
  if (summary.status === "dry-run") {
    log(`演练：${explainStop(summary, t)}`)
    if (summary.plan?.length) { log("本轮会按这个顺序提交："); summary.plan.forEach((u, i) => log(`  ${i + 1}. ${u}`)) }
    return { summary, code: 0 }
  }
  log(`本轮：已请求 ${summary.requested.length}，已收录出队 ${summary.indexed.length}，失败 ${summary.failed.length}；${explainStop(summary, t)}`)
  for (const f of summary.failed) log(`  失败 ${f.url}：${f.error}`)
  const left = Object.values(loadState(dir).entries).filter((e) => e.status === "pending").length
  return { summary, code: stopExitCode(summary, left > 0) }
}

export async function main(argv = process.argv.slice(2), { log = console.log } = {}) {
  const o = parseCli(argv)
  const cmd = o._[0]
  if (o.help || !cmd) { log(usage()); return o.help ? 0 : 1 }
  const dir = queueDir()

  if (cmd === "status") {
    const snap = queueSnapshot(dir)
    if (o.json) {
      const { stats } = snap
      log(JSON.stringify({
        queueDir: snap.dir, now: snap.now,
        quota: {
          limit: stats.limit, used: stats.used, remaining: stats.remaining, windowHours: stats.windowMs / 3600_000, usedToday: snap.usedToday,
          canSubmitNow: stats.canSubmit, nextSlotAt: stats.nextSlotAt ? new Date(stats.nextSlotAt).toISOString() : null,
          blockedUntil: stats.blocked ? new Date(stats.blocked.until).toISOString() : null, blockedReason: stats.blocked?.reason ?? null,
          openAt: new Date(stats.openAt).toISOString(),
        },
        consumer: snap.consumer, counts: snap.counts, lastDrain: snap.lastDrain,
        pending: snap.pending.map((e) => ({ url: e.url, property: e.property, priority: e.priority, sources: e.sources, recrawlBefore: e.recrawlBefore ?? null, lastCrawlTime: e.lastInspect?.lastCrawlTime ?? null, attempts: e.attempts, lastError: e.lastError ?? null, nextAttemptAt: e.nextAttemptAt ?? null, addedAt: e.addedAt })),
        ledger: snap.ledger,
      }, null, 2))
    } else {
      log(renderStatus(snap, { rows: o.rows ? Number(o.rows) : 30 }))
    }
    return 0
  }

  if (cmd === "add") {
    await cmdAdd(o, { dir, log })
    if (!o["no-drain"]) {
      const { code } = await cmdDrain(o, { dir, log })
      const snap = queueSnapshot(dir)
      log(`\n队列现状：待办 ${snap.counts.pending ?? 0} 条；近 ${snap.stats.windowMs / 3600_000} 小时已用 ${snap.stats.used}/${snap.stats.limit}；${snap.stats.canSubmit ? "窗口现在开着" : `最早可提交 ${fmtLocal(snap.stats.openAt)}（${fmtRel(snap.stats.openAt, Date.now())}）`}`)
      return code === 1 ? 1 : 0
    }
    return 0
  }

  if (cmd === "drain") return (await cmdDrain(o, { dir, log })).code

  if (cmd === "remove" || cmd === "retry") {
    const urls = o._.slice(1).map(normalizeUrl)
    if (!urls.length) throw new Error(`${cmd} 至少给一个地址`)
    const res = await withState(dir, (st) => urls.map((u) => {
      const e = st.entries[u]
      if (!e) return `${u}：不在队列里`
      if (cmd === "remove") { delete st.entries[u]; return `${u}：已移除` }
      if (e.status === "pending") return `${u}：本来就在待办里`
      Object.assign(e, { status: "pending", attempts: 0, lastError: null, nextAttemptAt: null, seq: ++st.seq, updatedAt: new Date().toISOString() })
      return `${u}：已重新入队`
    }))
    res.forEach((l) => log(l))
    return 0
  }

  if (cmd === "record") {
    if (!o.url) throw new Error("record 需要 --url")
    const r = await withState(dir, (st) => recordSubmission(st, { url: o.url, property: o.property, source: o.source ?? "external", at: o.at ?? new Date().toISOString() }))
    log(`已补记：${r.url}${r.ledgerAdded ? "（进账本，占一个额度）" : "（账本里已有，没重复记）"}`)
    return 0
  }

  if (cmd === "import-state") {
    const files = o._.slice(1)
    if (!files.length) throw new Error("import-state 至少给一个状态文件")
    let total = 0
    for (const f of files) {
      const legacy = JSON.parse(readFileSync(resolve(f), "utf8"))
      const n = await withState(dir, (st) => importLegacyState(st, legacy, { source: `state:${f.split("/").slice(-3).join("/")}` }))
      log(`${f}：补进账本 ${n} 条`)
      total += n
    }
    log(`共补进 ${total} 条`)
    return 0
  }

  if (cmd === "set-limit") {
    const n = Number(o._[1])
    if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error("set-limit 需要 1–100 的整数")
    await withState(dir, (st) => { st.settings.dailyLimit = n })
    const st = loadState(dir)
    log(`每日上限已设为 ${n}（滚动 ${DEFAULTS.windowHours} 小时）；当前已用 ${windowStats(st).used}`)
    return 0
  }

  throw new Error(`未知子命令：${cmd}\n${usage()}`)
}

function isMain() {
  if (!process.argv[1]) return false
  try { return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
}

if (isMain()) {
  main().then((code) => { process.exitCode = code }).catch((e) => { console.error(`错误：${e.message}`); process.exitCode = 1 })
}

