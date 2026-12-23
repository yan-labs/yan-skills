/**
 * lib-gsc-queue.mjs —— Google「请求编入索引」的全机统一队列（库）。
 *
 * 为什么有它：Search Console 的「请求编入索引」额度是**账号级的滚动 24 小时硬配额**
 * （后端返回 RESOURCE_EXHAUSTED），不是每个任务线、每个站各一份。几条任务线各自直接跑
 * `gsc-request-indexing.mjs` 互不知情，谁先到谁抢，重要页面反而交不上，还会因高频触发
 * 反滥用限流（PERMISSION_DENIED）。解法是全机只有一个队列、一个消费者：
 *
 *   任何任务线要请求收录 → 往同一个队列放（站点、地址、优先级、来源）
 *   → 一处按站轮流、按页优先级和额度窗口消费（同一时刻只有一个消费者持 drain.lock）
 *   → 提交前先用 Search Console API 做零配额 inspect，已收录的直接出队、不占额度
 *   → 撞限就把闸门关到下一个窗口，之后的调用只入队、不再碰浏览器。
 *
 * 入口：
 *   - `gsc-queue.mjs`            队列 CLI（add / drain / status / remove / retry / record / import-state / set-limit）
 *   - `gsc-request-indexing.mjs` 老入口，参数照旧能用，但内部改走本队列（见该脚本文件头）
 *
 * 数据位置（机器级运行状态，不进 Git，不随 Skill 分发）：
 *   `$GSC_QUEUE_DIR`，缺省 `$RANKUP_HOME/state/gsc-queue/`（`RANKUP_HOME` 缺省 `~/.rankup`）：
 *   `queue.json`（条目、额度账本、闸门）、`state.lock/`（短互斥）、`drain.lock/`（消费者独占）。
 *   临时文件放 `$GSC_QUEUE_TMP`，缺省 `/tmp/gsc-queue/`，消费结束即清。
 *
 * 并发保证：
 *   - 所有读改写都在 `state.lock`（`mkdir` 原子互斥）里完成，写文件走「临时文件 + rename」，
 *     读取不加锁也不会读到半截内容；多个进程同时 add 不丢条目、同一地址不会出现两条。
 *   - 同一地址只有一条：重复 add 合并来源、优先级取大；已提交过的地址在冷却期内拒绝再入队。
 *   - 消费者独占：`drain.lock` 里记 pid 与令牌；持有者进程死了或 15 分钟无心跳视为陈旧可接管。
 *     worker（`gsc-request-indexing.mjs` 的浏览器驱动模式）必须带这把锁的令牌才肯干活，
 *     所以绕开队列直接起浏览器提交是走不通的。
 *   - 额度账本（ledger）只记真正提交成功的时间；窗口内条数 ≥ 上限就不再提交。
 *
 * 纯函数与带依赖注入的 drain（inspect / runDriver / now / log 都可替换）全部 `export`，
 * 测试不碰浏览器、不碰网络。离线测试：`node --test tests/gsc-queue.test.mjs`。
 *
 * 已验证：2026-12-11（队列并发与去重、窗口算术、drain 编排由离线测试覆盖；
 * 真实 API inspect 与老入口路由在真实账号上跑过；真实浏览器提交路径本身未改动）。
 */
import {
  existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { randomBytes } from "node:crypto"
import { execFileSync, spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

/* ── 常量 ─────────────────────────────────────────────────────── */

export const QUEUE_VERSION = 1
export const DEFAULTS = Object.freeze({
  dailyLimit: 6,              // 滚动窗口内最多提交几条。简报口径「约 6 条」；用 `set-limit` 或 `GSC_QUEUE_DAILY_LIMIT` 调整
  windowHours: 24,
  windowMarginMs: 2 * 60_000, // 窗口开启时刻之外多等 2 分钟，别卡着点提交
  noLedgerBlockHours: 6,      // 撞限但账本里一条都没有（别处用掉了）：先停 6 小时
  serviceCooldownMin: 30,     // 后端「无法处理请求」（反滥用限流）后的冷却
  maxAttempts: 4,             // 同一地址非配额类失败累计几次后转 failed，等人工 retry
  retryBackoffMin: 20,        // 失败重试退避：次数 × 20 分钟
  requestedCooldownDays: 14,  // 已请求过的地址，这么久之内不再入队（重复请求不改队列顺序，只白费额度）
  indexedRecheckHours: 24,    // 已确认收录的地址，这么久之内再 add 直接跳过
  inspectFreshMin: 10,        // 提交前 inspect 结果在这个时间内算新鲜，不重复调 API
  pruneStaleHours: 6,         // 闸门关着时顺手清理：inspect 结果超过这个时间没更新的待办才重查
  pruneMaxPerPass: 80,
  historyKeepDays: 30,        // 已完成（requested/indexed/failed）条目留多久，用于去重与审计
  ledgerKeepHours: 72,
  drainStaleMin: 15,          // drain.lock 超过这么久没有心跳就算陈旧
  driverTimeoutPerUrlMin: 6,
  inspectFailureLimit: 3,     // 连续这么多次 API inspect 失败就本轮不再用 API（浏览器侧仍会核对）
})

export const PRIORITY_LEVELS = Object.freeze({ urgent: 90, high: 70, normal: 50, low: 30 })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const iso = (ms) => new Date(ms).toISOString()
const HOUR = 3600_000

/* ── 位置 ─────────────────────────────────────────────────────── */

export function queueDir(env = process.env) {
  if (env.GSC_QUEUE_DIR) return resolve(env.GSC_QUEUE_DIR)
  const home = env.RANKUP_HOME ? resolve(env.RANKUP_HOME) : join(homedir(), ".rankup")
  return join(home, "state", "gsc-queue")
}
export function tmpRoot(env = process.env) {
  return env.GSC_QUEUE_TMP ? resolve(env.GSC_QUEUE_TMP) : "/tmp/gsc-queue"
}

/* ── 目录锁（mkdir 原子互斥）──────────────────────────────────────── */

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === "EPERM" }
}
function readOwner(lockDir) {
  try { return JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")) } catch { return null }
}
function lockAgeMs(lockDir) {
  try { return Date.now() - statSync(lockDir).mtimeMs } catch { return null }
}

/** 锁陈旧（持有者进程已死，或超过 staleMs 没有心跳）就接管。返回 true 表示「可以重试拿锁」。 */
function breakIfStale(lockDir, staleMs) {
  const age = lockAgeMs(lockDir)
  if (age === null) return true // 锁目录刚被释放
  const owner = readOwner(lockDir)
  const dead = owner ? !pidAlive(owner.pid) : age > 5_000 // 没有 owner.json：可能正在创建，等 5 秒再算
  if (!(dead || age > staleMs)) return false
  const again = readOwner(lockDir)
  if ((again?.token ?? null) !== (owner?.token ?? null)) return false // 判定期间换了主人
  const gone = `${lockDir}.stale.${process.pid}.${Date.now()}`
  try { renameSync(lockDir, gone); rmSync(gone, { recursive: true, force: true }) } catch { return false }
  return true
}

/** 拿锁。waitMs=0 只试一次。拿不到返回 null。 */
export async function acquireLock(lockDir, { staleMs = 30_000, waitMs = 15_000 } = {}) {
  const deadline = Date.now() + waitMs
  mkdirSync(dirname(lockDir), { recursive: true })
  const token = randomBytes(8).toString("hex")
  for (;;) {
    try {
      mkdirSync(lockDir)
      writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, token, at: iso(Date.now()) }))
      return {
        token,
        dir: lockDir,
        touch() { try { const n = new Date(); utimesSync(lockDir, n, n) } catch { /* 锁已被接管 */ } },
        release() {
          if (readOwner(lockDir)?.token !== token) return // 已被别人接管，别误删
          try { rmSync(lockDir, { recursive: true, force: true }) } catch { /* ignore */ }
        },
      }
    } catch (e) {
      if (e.code !== "EEXIST") throw e
    }
    if (breakIfStale(lockDir, staleMs)) continue
    if (Date.now() >= deadline) return null
    await sleep(10 + Math.random() * 30)
  }
}

/* ── 状态文件 ─────────────────────────────────────────────────── */

export function emptyState() {
  return { version: QUEUE_VERSION, seq: 0, settings: {}, entries: {}, ledger: [], gate: {}, meta: {} }
}

export function loadState(dir) {
  const p = join(dir, "queue.json")
  if (!existsSync(p)) return emptyState()
  let parsed
  try { parsed = JSON.parse(readFileSync(p, "utf8")) } catch (e) {
    throw new Error(`队列文件损坏：${p}（${e.message}）。为避免丢条目不自动重置，需要人工检查后处理。`)
  }
  return { ...emptyState(), ...parsed, settings: parsed.settings ?? {}, entries: parsed.entries ?? {}, ledger: parsed.ledger ?? [], gate: parsed.gate ?? {}, meta: parsed.meta ?? {} }
}

function saveStateAtomic(dir, state) {
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `.queue.json.${process.pid}.${randomBytes(4).toString("hex")}.tmp`)
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n")
  renameSync(tmp, join(dir, "queue.json"))
}

/**
 * 在 state.lock 里读改写。`fn(state)` 必须是同步函数（别在锁里做网络请求）；
 * 返回值原样返回；状态没变就不落盘。
 */
export async function withState(dir, fn) {
  const lock = await acquireLock(join(dir, "state.lock"), { staleMs: 30_000, waitMs: 30_000 })
  if (!lock) throw new Error("拿不到队列状态锁（等了 30 秒）")
  try {
    const state = loadState(dir)
    const before = JSON.stringify(state)
    const result = fn(state)
    if (JSON.stringify(state) !== before) saveStateAtomic(dir, state)
    return result
  } finally {
    lock.release()
  }
}

/* ── 基本类型工具 ─────────────────────────────────────────────── */

export function normalizeUrl(u) {
  const x = new URL(String(u).trim())
  if (!/^https?:$/.test(x.protocol)) throw new Error(`只支持 http(s) 地址：${u}`)
  x.hash = ""
  return x.toString()
}

export function parsePriority(v, fallback = PRIORITY_LEVELS.normal) {
  if (v === undefined || v === null || v === "") return fallback
  const s = String(v).trim().toLowerCase()
  if (Object.hasOwn(PRIORITY_LEVELS, s)) return PRIORITY_LEVELS[s]
  const n = Number(s)
  if (!Number.isFinite(n)) throw new Error(`无效优先级：${v}（用 urgent/high/normal/low 或 0–100 的数字）`)
  return Math.max(0, Math.min(100, Math.round(n)))
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i

export function parseRecrawlBefore(v) {
  if (v === undefined || v === null || v === "") return null
  const s = String(v).trim()
  const ms = Date.parse(s)
  if (!ISO_DATE_RE.test(s) || !Number.isFinite(ms)) {
    throw new Error(`无效 recrawlBefore 时间：${v}（需为 ISO 时间，如 2026-12-05T12:22:45Z）`)
  }
  return iso(ms)
}

/** 判断一次 inspect 结果是否满足条目要求（可出队）。有 recrawlBefore 时要求 PASS 且 lastCrawlTime >= recrawlBefore。 */
export function isIndexedSatisfied(entry, r) {
  if (!r?.indexed) return false
  if (!entry?.recrawlBefore) return true
  const threshold = Date.parse(entry.recrawlBefore)
  if (!Number.isFinite(threshold)) return true
  const crawled = r.lastCrawlTime ? Date.parse(r.lastCrawlTime) : NaN
  return Number.isFinite(crawled) && crawled >= threshold
}

export function dailyLimitOf(state, env = process.env) {
  const fromEnv = Number(env.GSC_QUEUE_DAILY_LIMIT)
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv
  const fromState = Number(state?.settings?.dailyLimit)
  if (Number.isInteger(fromState) && fromState > 0) return fromState
  return DEFAULTS.dailyLimit
}

/* ── 入队与去重 ───────────────────────────────────────────────── */

function pushUnique(arr, v, cap = 8) {
  if (!v || arr.includes(v)) return
  arr.push(v)
  while (arr.length > cap) arr.shift()
}

/**
 * 往 state 里加一批条目（在 withState 里调用）。
 * item: { url, property?, priority?, source?, note?, recrawlBefore? }
 * opts: { property, priority, source, note, recrawlBefore, now, resubmit, requestedCooldownDays }
 * 返回每条的结果：{ url, action: added|merged|requeued|skipped|error, reason? }
 */
export function addEntries(state, items, opts = {}) {
  const t = opts.now ?? Date.now()
  const cooldownMs = (opts.requestedCooldownDays ?? DEFAULTS.requestedCooldownDays) * 24 * HOUR
  const out = []
  for (const item of items) {
    let key
    try { key = normalizeUrl(item.url) } catch (e) { out.push({ url: String(item.url), action: "error", reason: e.message }); continue }
    let priority
    try { priority = parsePriority(item.priority ?? opts.priority) } catch (e) { out.push({ url: key, action: "error", reason: e.message }); continue }
    let recrawlBefore
    try { recrawlBefore = parseRecrawlBefore(item.recrawlBefore ?? opts.recrawlBefore) } catch (e) { out.push({ url: key, action: "error", reason: e.message }); continue }
    const source = item.source ?? opts.source ?? "unknown"
    const note = item.note ?? opts.note
    const existing = state.entries[key]
    const property = item.property ?? opts.property ?? existing?.property
    if (!property) { out.push({ url: key, action: "error", reason: "缺少 property（站点资源），也没能从已验证资源里推断出来" }); continue }

    if (!existing) {
      state.entries[key] = {
        url: key, property, priority, seq: ++state.seq, status: "pending", sources: [source],
        addedAt: iso(t), updatedAt: iso(t), attempts: 0,
        ...(note ? { note } : {}),
        ...(recrawlBefore ? { recrawlBefore } : {}),
      }
      out.push({ url: key, action: "added" })
      continue
    }
    if (existing.status === "pending") {
      existing.priority = Math.max(existing.priority, priority)
      pushUnique(existing.sources, source)
      if (!existing.property) existing.property = property
      if (note && !existing.note) existing.note = note
      if (recrawlBefore) {
        const prevMs = existing.recrawlBefore ? Date.parse(existing.recrawlBefore) : -Infinity
        if (Date.parse(recrawlBefore) > prevMs) {
          existing.recrawlBefore = recrawlBefore
          existing.lastInspect = null
        }
      }
      existing.updatedAt = iso(t)
      out.push({ url: key, action: "merged" })
      continue
    }
    if (existing.status === "requested" && !opts.resubmit) {
      const age = t - Date.parse(existing.requestedAt ?? existing.updatedAt)
      if (age < cooldownMs) { out.push({ url: key, action: "skipped", reason: "requested-recently", at: existing.requestedAt }); continue }
    }
    if (existing.status === "indexed" && !opts.resubmit) {
      const age = t - Date.parse(existing.indexedAt ?? existing.updatedAt)
      const satisfiedByCrawl = !recrawlBefore || (
        existing.lastInspect?.lastCrawlTime
        && Number.isFinite(Date.parse(existing.lastInspect.lastCrawlTime))
        && Date.parse(existing.lastInspect.lastCrawlTime) >= Date.parse(recrawlBefore)
      )
      if (satisfiedByCrawl && age < DEFAULTS.indexedRecheckHours * HOUR) {
        out.push({ url: key, action: "skipped", reason: "indexed-recently", at: existing.indexedAt })
        continue
      }
    }
    // 已完成但过了冷却 / failed 被再次 add / 显式 resubmit / 带更新的 recrawlBefore：重新入队
    Object.assign(existing, {
      status: "pending", property, priority, seq: ++state.seq, attempts: 0, updatedAt: iso(t),
      sources: [source], addedAt: iso(t), nextAttemptAt: null, lastError: null, lastInspect: null,
    })
    if (note) existing.note = note
    if (recrawlBefore) existing.recrawlBefore = recrawlBefore
    else delete existing.recrawlBefore
    out.push({ url: key, action: "requeued" })
  }
  return out
}

export async function enqueue(dir, items, opts = {}) {
  return withState(dir, (state) => {
    const res = addEntries(state, items, opts)
    compact(state, opts.now ?? Date.now())
    return res
  })
}

/** 补记一条「队列之外已经提交成功」的请求：进账本（占额度）并记成 requested（防止再入队）。 */
export function recordSubmission(state, { url, property, source = "external", at, via = "record" }) {
  const key = normalizeUrl(url)
  const t = Date.parse(at ?? iso(Date.now()))
  if (!Number.isFinite(t)) throw new Error(`无效时间：${at}`)
  const dup = state.ledger.some((l) => l.url === key && Math.abs(Date.parse(l.at) - t) < 1000)
  if (!dup) state.ledger.push({ at: iso(t), url: key, property: property ?? null, source, via })
  const existing = state.entries[key]
  if (existing && existing.status === "pending") {
    existing.status = "requested"; existing.requestedAt = iso(t); existing.updatedAt = iso(Date.now())
  } else if (!existing) {
    state.entries[key] = {
      url: key, property: property ?? null, priority: PRIORITY_LEVELS.normal, seq: ++state.seq, status: "requested",
      sources: [source], addedAt: iso(t), updatedAt: iso(Date.now()), requestedAt: iso(t), attempts: 0,
    }
  } else if (!existing.requestedAt || Date.parse(existing.requestedAt) < t) {
    existing.status = "requested"; existing.requestedAt = iso(t); existing.updatedAt = iso(Date.now())
  }
  return { url: key, ledgerAdded: !dup }
}

/** 从老的状态文件（`--state` 写出的 JSON）补记历史：requested 进账本与去重历史。 */
export function importLegacyState(state, legacy, { source = "legacy-state", now = Date.now() } = {}) {
  const property = legacy?.property ?? null
  let imported = 0
  for (const [url, v] of Object.entries(legacy?.urls ?? {})) {
    if (v?.status !== "requested" || !v.checkedAt) continue
    const ageMs = now - Date.parse(v.checkedAt)
    if (!(ageMs < DEFAULTS.requestedCooldownDays * 24 * HOUR)) continue
    const r = recordSubmission(state, { url, property, source, at: v.checkedAt, via: "import" })
    if (r.ledgerAdded) imported++
  }
  return imported
}

/** 清理：过期的已完成条目、过期账本。 */
export function compact(state, t = Date.now()) {
  const cut = t - DEFAULTS.historyKeepDays * 24 * HOUR
  for (const [k, e] of Object.entries(state.entries)) {
    if (e.status !== "pending" && Date.parse(e.updatedAt ?? 0) < cut) delete state.entries[k]
  }
  const lcut = t - DEFAULTS.ledgerKeepHours * HOUR
  state.ledger = state.ledger.filter((l) => Date.parse(l.at) > lcut)
}

/* ── 排序、额度窗口 ───────────────────────────────────────────── */

// 用已成功提交的账本续接轮次，分次启动、切换资源或跳过已收录页都不会重置。
// 同一站点的不同 URL 前缀资源共享轮次，站点偏好只在本机设置。
export function pendingOrder(state, t = Date.now(), { eligibleOnly = false, env = process.env } = {}) {
  const preferred = new Set((env.GSC_QUEUE_PRIORITY_SITES ?? "").toLowerCase().split(",").map(s => s.trim()))
  const site = e => new URL(e.url).hostname.replace(/^www\./, "")
  const cutoff = t - (state.settings?.windowHours ?? DEFAULTS.windowHours) * HOUR
  const rounds = new Map()
  for (const row of state.ledger) {
    if (!row.url || Date.parse(row.at) <= cutoff) continue
    const host = site(row)
    rounds.set(host, (rounds.get(host) ?? 0) + 1)
  }
  return Object.values(state.entries)
    .filter(e => e.status === "pending" && (!eligibleOnly || !e.nextAttemptAt || Date.parse(e.nextAttemptAt) <= t))
    .sort((a, b) => b.priority - a.priority || a.seq - b.seq)
    .map(entry => {
      const host = site(entry)
      const round = rounds.get(host) ?? 0
      rounds.set(host, round + 1)
      return { entry, round, preferred: preferred.has(host) }
    })
    .sort((a, b) => a.round - b.round || b.preferred - a.preferred)
    .map(row => row.entry)
}

/** 滚动窗口统计：已用、剩余、下个名额释放时间、闸门。时间都是毫秒时间戳。 */
export function windowStats(state, t = Date.now(), { limit, env = process.env } = {}) {
  const L = limit ?? dailyLimitOf(state, env)
  const span = (state.settings?.windowHours ?? DEFAULTS.windowHours) * HOUR
  const inWin = state.ledger.map((l) => Date.parse(l.at)).filter((x) => x > t - span).sort((a, b) => a - b)
  const used = inWin.length
  const remaining = Math.max(0, L - used)
  const nextSlotAt = remaining > 0 ? null : inWin[used - L] + span
  const gateUntil = state.gate?.blockedUntil ? Date.parse(state.gate.blockedUntil) : null
  const blocked = gateUntil && gateUntil > t ? { until: gateUntil, reason: state.gate.reason ?? "unknown" } : null
  const canSubmit = remaining > 0 && !blocked
  const openAt = canSubmit ? t : Math.max(nextSlotAt ?? t, blocked?.until ?? t)
  return { limit: L, used, remaining, nextSlotAt, blocked, canSubmit, openAt, oldest: inWin[0] ?? null, windowMs: span }
}

/** 撞配额后闸门开到什么时候：账本里最早一条滚出窗口的时刻；账本是空的就先停几个小时。 */
export function quotaBlockUntil(state, t, { limit, env = process.env } = {}) {
  const L = limit ?? dailyLimitOf(state, env)
  const span = (state.settings?.windowHours ?? DEFAULTS.windowHours) * HOUR
  const inWin = state.ledger.map((l) => Date.parse(l.at)).filter((x) => x > t - span).sort((a, b) => a - b)
  let until
  if (inWin.length >= L) until = inWin[inWin.length - L] + span
  else if (inWin.length > 0) until = inWin[0] + span
  else until = t + DEFAULTS.noLedgerBlockHours * HOUR
  return until + DEFAULTS.windowMarginMs
}

/* ── inspect 结果与失败记账 ───────────────────────────────────── */

export function applyInspect(state, url, r, t) {
  const e = state.entries[url]
  if (!e || e.status !== "pending" || !r?.ok) return false
  e.lastInspect = {
    at: iso(t),
    verdict: r.verdict ?? null,
    coverageState: r.coverageState ?? null,
    lastCrawlTime: r.lastCrawlTime ?? null,
  }
  if (isIndexedSatisfied(e, r)) { e.status = "indexed"; e.indexedAt = iso(t); e.updatedAt = iso(t); return true }
  return false
}

const PERMANENT_ERROR = /没有权限|not verified as an owner|no permission|permission denied on property/i

function recordFailure(e, error, t) {
  e.attempts = (e.attempts ?? 0) + 1
  e.lastError = String(error ?? "unknown").slice(0, 300)
  e.updatedAt = iso(t)
  if (e.attempts >= DEFAULTS.maxAttempts || PERMANENT_ERROR.test(e.lastError)) {
    e.status = "failed"
    e.nextAttemptAt = null
  } else {
    e.nextAttemptAt = iso(t + e.attempts * DEFAULTS.retryBackoffMin * 60_000)
  }
}

/**
 * 把一块驱动结果落进队列状态（在 withState 里调用）。正常消费与「消费者被中断后的补账」共用。
 * 只处理仍是 pending 的条目，所以重复调用是幂等的。返回本块要不要停：quota / service-error / driver-crash / null。
 */
export function applyChunkResults(st, chunk, res, tApply, { env = process.env, summary = { requested: [], indexed: [], failed: [] } } = {}) {
  let stop = null
  const processed = new Set()
  for (const c of chunk) {
    const r = res.results?.[c.url]
    const e = st.entries[c.url]
    if (!e || e.status !== "pending" || !r) continue
    processed.add(c.url)
    const at = Number.isFinite(Date.parse(r.at)) ? Date.parse(r.at) : tApply
    if (r.status === "requested") {
      e.status = "requested"; e.requestedAt = iso(at); e.updatedAt = iso(tApply); e.attempts = 0; e.lastError = null
      st.ledger.push({ at: iso(at), url: e.url, property: e.property, source: e.sources[0] ?? "unknown", via: "queue" })
      summary.requested.push(e.url)
    } else if (r.status === "indexed") {
      e.status = "indexed"; e.indexedAt = iso(tApply); e.updatedAt = iso(tApply)
      summary.indexed.push(e.url)
    } else if (r.status === "url-mismatch") {
      e.lastError = "url-mismatch"
      e.updatedAt = iso(tApply)
      e.nextAttemptAt = iso(tApply + DEFAULTS.retryBackoffMin * 60_000)
      summary.failed.push({ url: e.url, error: e.lastError })
    } else if (r.status === "quota-stopped") {
      e.lastError = "quota"; e.updatedAt = iso(tApply)
      st.gate = { blockedUntil: iso(quotaBlockUntil(st, tApply, { env })), reason: "quota", setAt: iso(tApply), by: e.url }
      stop = "quota"
    } else if (r.status === "failed" && r.error === "gsc-service-error") {
      e.lastError = "gsc-service-error"; e.updatedAt = iso(tApply)
      st.gate = { blockedUntil: iso(tApply + DEFAULTS.serviceCooldownMin * 60_000), reason: "service-error", setAt: iso(tApply), by: e.url }
      stop = stop ?? "service-error"
    } else {
      recordFailure(e, r.error ?? r.reason ?? r.status, tApply)
      summary.failed.push({ url: e.url, error: e.lastError })
    }
  }
  // 浏览器登录态故障属于整机，不能耗尽每个 URL 的重试次数。
  if (res.exitCode === 3) stop ??= "session-unavailable"
  else if (res.exitCode !== 4 && res.crashed && processed.size === 0) {
    for (const c of chunk) { const e = st.entries[c.url]; if (e?.status === "pending") { recordFailure(e, res.crashed, tApply); summary.failed.push({ url: e.url, error: e.lastError }) } }
    stop = stop ?? "driver-crash"
  }
  st.meta.lastDrain = { at: iso(tApply), pid: process.pid, requested: summary.requested.length, stopReason: stop }
  compact(st, tApply)
  return stop
}

/* ── 消费者（drain）─────────────────────────────────────────────── */

/**
 * 消费一轮。依赖都可注入：
 *   inspect(entry) → { ok, indexed, verdict, coverageState } | { ok:false, error }
 *   runDriver({ property, urls, entries, token, runId, index }) → { results: { [url]: { status, error?, at? } }, exitCode, crashed? }
 * 返回 { status: ok|busy|dry-run, stopReason, requested[], indexed[], failed[], chunks, stats }。
 *
 * stopReason：queue-empty / window-full / blocked:quota / blocked:service-error / quota / service-error /
 *             driver-crash / driver-no-result / session-unavailable / max-requests / guard
 */
export async function drain(opts = {}) {
  const dir = opts.dir ?? queueDir()
  const now = opts.now ?? Date.now
  const log = opts.log ?? (() => {})
  const env = opts.env ?? process.env
  const summary = { status: "ok", stopReason: null, requested: [], indexed: [], failed: [], chunks: 0, stats: null }
  const useInspect = () => !opts.noInspect && typeof opts.inspect === "function"

  if (opts.dryRun) {
    const st = loadState(dir)
    const t = now()
    const stats = windowStats(st, t, { env })
    const order = pendingOrder(st, t, { eligibleOnly: true, env })
    summary.status = "dry-run"
    summary.stats = stats
    summary.plan = stats.canSubmit ? order.slice(0, stats.remaining).map((e) => e.url) : []
    summary.stopReason = stats.canSubmit ? (order.length ? "dry-run" : "queue-empty") : (stats.blocked ? `blocked:${stats.blocked.reason}` : "window-full")
    return summary
  }

  const lockDir = join(dir, "drain.lock")
  const lock = await acquireLock(lockDir, { staleMs: DEFAULTS.drainStaleMin * 60_000, waitMs: 0 })
  if (!lock) {
    summary.status = "busy"
    summary.holder = readOwner(lockDir)
    summary.stopReason = "busy"
    return summary
  }
  const heartbeat = setInterval(() => lock.touch(), 30_000)
  heartbeat.unref?.()
  const runId = `${Date.now().toString(36)}${randomBytes(2).toString("hex")}`
  const skippedProperties = new Set()
  let inspectFailures = 0
  let inspectOff = false

  /** 一次 inspect + 落账。已收录返回 true。 */
  async function inspectOne(e) {
    if (inspectOff || !useInspect()) return false
    let r
    try { r = await opts.inspect(e) } catch (err) { r = { ok: false, error: err.message } }
    if (!r?.ok) {
      inspectFailures++
      if (inspectFailures >= DEFAULTS.inspectFailureLimit) {
        inspectOff = true
        log(`  API inspect 连续失败 ${inspectFailures} 次，本轮不再用 API 预查（${String(r?.error ?? "").slice(0, 120)}）；浏览器侧提交前仍会核对`)
      }
      return false
    }
    inspectFailures = 0
    const t = now()
    const hit = await withState(dir, (st) => applyInspect(st, e.url, r, t))
    if (hit) { summary.indexed.push(e.url); log(`  已收录，出队（不占额度）：${e.url}`) }
    else if (r.indexed && e.recrawlBefore) {
      log(`  已收录但上次抓取（${r.lastCrawlTime ?? "未知"}）早于 ${e.recrawlBefore}，保留待办重抓：${e.url}`)
    }
    return hit
  }

  const fresh = (e, t) => e.lastInspect && t - Date.parse(e.lastInspect.at) < DEFAULTS.inspectFreshMin * 60_000

  /** 闸门关着时顺手清理：把已经收录的待办出队。 */
  async function prunePass() {
    if (!useInspect()) return
    const t0 = now()
    const cutoff = t0 - DEFAULTS.pruneStaleHours * HOUR
    const list = pendingOrder(loadState(dir)).filter((e) => !e.lastInspect || Date.parse(e.lastInspect.at) < cutoff).slice(0, DEFAULTS.pruneMaxPerPass)
    if (list.length) log(`  闸门关着，顺手 inspect ${list.length} 条待办，已收录的出队`)
    for (const e of list) { if (inspectOff) break; await inspectOne(e) }
  }

  try {
    for (let guard = 0; ; guard++) {
      if (guard > 200) { summary.stopReason = "guard"; break }
      const t = now()
      const snap = loadState(dir)
      const stats = windowStats(snap, t, { env })
      summary.stats = stats
      const budget = opts.maxRequests === undefined ? Infinity : opts.maxRequests - summary.requested.length
      if (!stats.canSubmit || budget <= 0) {
        summary.stopReason = budget <= 0 ? "max-requests" : stats.blocked ? `blocked:${stats.blocked.reason}` : "window-full"
        if (env.GSC_QUEUE_SCHEDULED !== "1") await prunePass()
        break
      }
      const order = pendingOrder(snap, t, { eligibleOnly: true, env }).filter(e => !skippedProperties.has(e.property))
      if (!order.length) { summary.stopReason = "queue-empty"; break }

      // 取一块：按站轮流，同一资源且重抓模式一致的连续最多 slots 条（浏览器一次只服务一个资源）
      const slots = Math.min(stats.remaining, budget)
      const chunk = []
      let prop = null
      let chunkRecrawl = null
      for (const e of order) {
        if (chunk.length >= slots) break
        const wantRecrawl = Boolean(e.recrawlBefore)
        if (prop !== null && (e.property !== prop || wantRecrawl !== chunkRecrawl)) break
        if (!fresh(e, t) && (await inspectOne(e))) continue
        prop = e.property
        chunkRecrawl = wantRecrawl
        chunk.push(e)
      }
      if (!chunk.length) continue // 扫到的全是已收录、已出队，回头重新取

      summary.chunks++
      log(`  提交一块：${chunk.length} 条（资源 ${prop}），窗口已用 ${stats.used}/${stats.limit}`)
      let res
      try {
        res = await opts.runDriver({ property: prop, urls: chunk.map((e) => e.url), entries: chunk, token: lock.token, runId, index: summary.chunks, dir })
      } catch (err) {
        res = { results: {}, exitCode: null, crashed: `driver-exception: ${err.message}` }
      }

      const tApply = now()
      const stop = await withState(dir, (st) => applyChunkResults(st, chunk, res, tApply, { env, summary }))
      if (stop) { summary.stopReason = stop; break }
      if (res.exitCode === 4) {
        skippedProperties.add(prop)
        summary.failed.push({ url: chunk.find(e => !res.results?.[e.url])?.url ?? chunk[0].url, error: "property-mismatch" })
        log("  GSC 资源不匹配，本轮跳过该资源，保留待办")
        continue
      }
      if (!Object.keys(res.results ?? {}).length) { summary.stopReason = "driver-no-result"; break } // 一条结果都没有，别原地打转
    }
  } finally {
    clearInterval(heartbeat)
    try { rmSync(join(tmpRoot(env), `run-${runId}`), { recursive: true, force: true }) } catch { /* ignore */ }
    lock.release()
  }
  summary.stats = windowStats(loadState(dir), now(), { env })
  return summary
}

/* ── 真实依赖：API inspect、浏览器驱动 ─────────────────────────────── */

/** 零配额的 Search Console API inspect。凭据发现沿用 gsc-api.mjs。失败返回 { ok:false }，不抛。 */
export function createApiInspector({ env = process.env } = {}) {
  let client = null
  let gsc = null
  return async function inspect(entry) {
    try {
      gsc ??= await import("./gsc-api.mjs")
      if (!client) client = gsc.createAuthClient(gsc.loadCredential(gsc.resolveCredentialPath(undefined, env)))
      const r = await gsc.inspectUrl(client, { property: entry.property, inspectionUrl: entry.url })
      const s = r.summary
      return { ok: true, indexed: s.verdict === "PASS", verdict: s.verdict, coverageState: s.coverageState, lastCrawlTime: s.lastCrawlTime }
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e).slice(0, 300) }
    }
  }
}

const HERE = dirname(fileURLToPath(import.meta.url))
export function workerScriptPath(env = process.env) {
  return env.GSC_QUEUE_DRIVER_SCRIPT ? resolve(env.GSC_QUEUE_DRIVER_SCRIPT) : join(HERE, "gsc-request-indexing.mjs")
}

/** worker 验证：令牌必须等于当前 drain.lock 持有者的令牌，且持有者进程还活着。 */
export function verifyWorkerToken(env = process.env) {
  const tok = env.GSC_QUEUE_WORKER_TOKEN
  if (!tok) return false
  const owner = readOwner(join(queueDir(env), "drain.lock"))
  return Boolean(owner && owner.token === tok && pidAlive(owner.pid))
}

/** 异常收场（被杀、超时、崩溃）后兜底关掉 worker 开的浏览器会话；会话本来就不在也无所谓。 */
function closeBrowserSession(name) {
  const options = { stdio: "ignore", timeout: 20_000, env: { ...process.env, OPENCLI_GROUP: name } } // worker 用会话名当任务组名
  for (const args of [["--session", name, "--window", "dedicated", "close"], ["group", "close", name]]) {
    try { execFileSync("opencli", ["browser", ...args], options) } catch { /* 会话已关或没有 opencli */ }
  }
}

/** 默认驱动：起一个子进程跑 `gsc-request-indexing.mjs`（worker 模式），读它写的状态文件当结果。 */
export function createDefaultDriver({ env = process.env, log = () => {}, extraArgs = [] } = {}) {
  return async function runDriver({ property, urls, entries, token, runId, index, dir }) {
    const tmp = join(tmpRoot(env), `run-${runId}`)
    mkdirSync(tmp, { recursive: true })
    const urlsFile = join(tmp, `urls-${index}.txt`)
    const stateFile = join(tmp, `state-${index}.json`)
    writeFileSync(urlsFile, urls.join("\n") + "\n")
    const sessionName = `gsc-queue-${runId}-${index}`
    const requestIndexed = Boolean(entries?.length) && entries.every((e) => Boolean(e.recrawlBefore))
    const args = [workerScriptPath(env), "--property", property, "--urls", urlsFile, "--state", stateFile,
      "--session", sessionName, "--limit", String(urls.length), ...(requestIndexed ? ["--request-indexed"] : []), ...extraArgs]
    const timeoutMs = (urls.length * DEFAULTS.driverTimeoutPerUrlMin + 5) * 60_000
    const child = spawn(process.execPath, args, {
      stdio: env.GSC_QUEUE_SCHEDULED === "1" ? "ignore" : ["ignore", "inherit", "inherit"],
      env: { ...env, GSC_QUEUE_WORKER_TOKEN: token, GSC_QUEUE_DIR: dir },
    })
    let timedOut = false
    const killer = setTimeout(() => { timedOut = true; child.kill("SIGTERM") }, timeoutMs)
    const readResults = () => {
      const out = {}
      try {
        const st = JSON.parse(readFileSync(stateFile, "utf8"))
        for (const u of urls) {
          const v = st.urls?.[u]
          if (v?.status) out[u] = { status: v.status, error: v.error, at: v.checkedAt }
        }
      } catch { /* 子进程没来得及写状态文件 */ }
      return out
    }
    // 消费者被 SIGINT/SIGTERM 打断：先杀掉浏览器 worker，再把它已经提交成功的补记进账本，免得额度记少了
    const onSignal = (sig) => {
      try { child.kill("SIGTERM") } catch { /* ignore */ }
      const done = async () => {
        await new Promise((r) => setTimeout(r, 1500))
        closeBrowserSession(sessionName)
        try { await withState(dir, (st) => applyChunkResults(st, entries ?? [], { results: readResults() }, Date.now(), { env })) } catch { /* 尽力而为 */ }
        process.exit(sig === "SIGINT" ? 130 : 143)
      }
      void done()
    }
    process.once("SIGINT", onSignal)
    process.once("SIGTERM", onSignal)
    const { code, signal } = await new Promise((res) => {
      child.on("error", (e) => res({ code: null, signal: `spawn-error:${e.message}` }))
      child.on("close", (c, s) => res({ code: c, signal: s }))
    })
    clearTimeout(killer)
    process.removeListener("SIGINT", onSignal)
    process.removeListener("SIGTERM", onSignal)
    if (timedOut || signal || ![0, 1, 2, 3, 4].includes(code)) closeBrowserSession(sessionName)
    const results = readResults()
    const crashed = Object.keys(results).length === 0 && (![0, 2, 3, 4].includes(code) ? `worker 退出码 ${code ?? signal}${timedOut ? "（超时被杀）" : ""}` : null)
    log(`  worker 结束：退出码 ${code ?? signal}，拿到 ${Object.keys(results).length}/${urls.length} 条结果`)
    return { results, exitCode: code, crashed }
  }
}

/** 用真实依赖（API inspect + 浏览器 worker）消费一轮。CLI 与老入口共用。 */
export async function drainReal({ dir, env = process.env, log = console.log, noInspect = false, maxRequests, driverArgs = [], dryRun = false } = {}) {
  noInspect = noInspect || env.GSC_QUEUE_NO_INSPECT === "1" // 应急/测试开关：不用 API 预查，只靠浏览器侧核对
  return drain({
    dryRun,
    dir, env, log, noInspect, maxRequests,
    inspect: noInspect ? undefined : createApiInspector({ env }),
    runDriver: createDefaultDriver({ env, log, extraArgs: driverArgs }),
  })
}

/** 一句话说明这一轮为什么停（给人看）。 */
export function explainStop(summary, t = Date.now()) {
  const s = summary.stats
  const at = (ms) => `${fmtLocal(ms)}，${fmtRel(ms, t)}`
  switch (summary.stopReason) {
    case "queue-empty": return "队列里没有可提交的待办了"
    case "window-full": return `额度窗口已满（${s.used}/${s.limit}），下个名额 ${at(s.nextSlotAt)}`
    case "blocked:quota": case "quota": return `命中配额，闸门关到 ${at(s.blocked?.until ?? s.openAt)}，不再空转`
    case "blocked:service-error": case "service-error": return `Google 暂时无法处理请求（反滥用限流），冷却到 ${at(s.blocked?.until ?? s.openAt)}`
    case "busy": return `另一个消费者正在处理（pid ${summary.holder?.pid ?? "?"}），本次只入队、不重复起浏览器`
    case "max-requests": return "已达本次请求条数上限"
    case "session-unavailable": return "GSC 登录或浏览器未恢复，保留待办，下次重试"
    case "driver-crash": return "浏览器 worker 异常退出，已记失败并退避重试"
    case "driver-no-result": return "浏览器 worker 没有返回任何结果，先停下"
    case "dry-run": return "只演练，没有动队列"
    default: return summary.stopReason ?? "结束"
  }
}

/* ── 站点资源推断（没传 --property 时用）───────────────────────── */

/** 从已验证资源列表里给 URL 选资源：先 URL 前缀资源（最长前缀），再网域资源（最长后缀）。 */
export function resolveProperty(url, siteUrls) {
  let host
  try { host = new URL(url).hostname.toLowerCase() } catch { return null }
  const prefixes = siteUrls.filter((s) => /^https?:\/\//.test(s) && url.startsWith(s)).sort((a, b) => b.length - a.length)
  if (prefixes.length) return prefixes[0]
  const domains = siteUrls
    .filter((s) => s.startsWith("sc-domain:"))
    .map((s) => s.slice("sc-domain:".length).toLowerCase())
    .filter((d) => host === d || host.endsWith(`.${d}`))
    .sort((a, b) => b.length - a.length)
  return domains.length ? `sc-domain:${domains[0]}` : null
}

/* ── 展示 ─────────────────────────────────────────────────────── */

const pad = (n) => String(n).padStart(2, "0")
export function fmtLocal(ms) {
  if (!Number.isFinite(ms)) return "-"
  const d = new Date(ms)
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? "+" : "-"
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}（UTC${sign}${Math.floor(Math.abs(off) / 60)}）`
}
export function fmtRel(ms, t = Date.now()) {
  const m = Math.round((ms - t) / 60_000)
  if (m <= 0) return "现在"
  return m >= 60 ? `约 ${Math.floor(m / 60)} 小时 ${m % 60} 分钟后` : `${m} 分钟后`
}

export function queueSnapshot(dir, t = Date.now(), env = process.env) {
  const st = loadState(dir)
  const stats = windowStats(st, t, { env })
  const pending = pendingOrder(st, t, { env })
  const counts = {}
  for (const e of Object.values(st.entries)) counts[e.status] = (counts[e.status] ?? 0) + 1
  const owner = readOwner(join(dir, "drain.lock"))
  const consumer = owner && pidAlive(owner.pid) ? { busy: true, pid: owner.pid, since: owner.at } : { busy: false }
  const startOfDay = new Date(t); startOfDay.setHours(0, 0, 0, 0)
  const usedToday = st.ledger.filter((l) => Date.parse(l.at) >= startOfDay.getTime()).length
  return { dir, now: iso(t), stats, counts, pending, consumer, usedToday, ledger: st.ledger, gate: st.gate, lastDrain: st.meta?.lastDrain ?? null }
}

export function renderStatus(snap, { rows = 30 } = {}) {
  const t = Date.parse(snap.now)
  const s = snap.stats
  const out = []
  out.push(`GSC 请求收录队列（${snap.dir}）`)
  out.push(`额度：滚动 ${s.windowMs / HOUR} 小时已用 ${s.used}/${s.limit}（本地今天已提交 ${snap.usedToday} 条）`)
  if (s.blocked) out.push(`闸门：关（${s.blocked.reason}），${fmtLocal(s.blocked.until)} 才再开（${fmtRel(s.blocked.until, t)}）`)
  if (s.remaining <= 0) out.push(`窗口：已满，下个名额 ${fmtLocal(s.nextSlotAt)} 释放（${fmtRel(s.nextSlotAt, t)}）`)
  if (s.canSubmit) out.push(`窗口：现在可提交，还剩 ${s.remaining} 个名额`)
  else out.push(`最早可提交时间：${fmtLocal(s.openAt)}（${fmtRel(s.openAt, t)}）`)
  out.push(`消费者：${snap.consumer.busy ? `运行中（pid ${snap.consumer.pid}，${snap.consumer.since}）` : "空闲"}`)
  const c = snap.counts
  out.push(`条目：待办 ${c.pending ?? 0}，已请求 ${c.requested ?? 0}，已收录出队 ${c.indexed ?? 0}，失败待人工 ${c.failed ?? 0}`)
  if (snap.pending.length) {
    out.push("", `待办（按提交顺序，前 ${Math.min(rows, snap.pending.length)}/${snap.pending.length} 条）：`)
    snap.pending.slice(0, rows).forEach((e, i) => {
      const retry = e.nextAttemptAt && Date.parse(e.nextAttemptAt) > t ? ` 重试于 ${fmtLocal(Date.parse(e.nextAttemptAt))}` : ""
      const err = e.lastError ? ` 上次：${e.lastError}` : ""
      const recrawl = e.recrawlBefore ? ` 重抓<${e.recrawlBefore}` : ""
      out.push(`${String(i + 1).padStart(3)}. [${String(e.priority).padStart(3)}] ${e.url}  ${e.property}  来源 ${e.sources.join(",")}${recrawl}${err}${retry}`)
    })
  }
  const recent = snap.ledger.slice().sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 10)
  if (recent.length) {
    out.push("", "账本（近 72 小时已提交，新的在前）：")
    for (const l of recent) out.push(`  ${fmtLocal(Date.parse(l.at))}  ${l.url}  来源 ${l.source}`)
  }
  return out.join("\n")
}
