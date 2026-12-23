// GSC「请求编入索引」全机统一队列的离线测试：不碰浏览器、不碰网络、不碰真实队列目录。
// 覆盖：入队去重与合并、优先级排序、滚动窗口算术、drain 编排（inspect 出队不占额度 / 撞限停到下个窗口 /
// 反滥用冷却 / 失败退避 / 严格优先级分块）、多进程并发入队不丢不重、多进程并发消费不超额不重复提交、
// 老入口 gsc-request-indexing.mjs 路由进队列且 worker 模式不能被绕开。
import assert from "node:assert/strict"
import test, { after, before } from "node:test"
import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  DEFAULTS, acquireLock, addEntries, applyInspect, compact, drain, dailyLimitOf, emptyState, enqueue, importLegacyState,
  isIndexedSatisfied, loadState, normalizeUrl, parsePriority, parseRecrawlBefore, pendingOrder, queueDir, queueSnapshot, quotaBlockUntil, recordSubmission,
  renderStatus, resolveProperty, verifyWorkerToken, windowStats, withState,
} from "../scripts/lib-gsc-queue.mjs"
import { launchAgent, runDaily } from "../scripts/gsc-queue-daily.mjs"
import { ensureSearchBoxReady, findExactThenIncludesMatch, legacyRecordFor, requireInspectionTarget } from "../scripts/gsc-request-indexing.mjs"
import { main as queueMain, parseCli, stopExitCode } from "../scripts/gsc-queue.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPTS = join(HERE, "..", "scripts")
const LIB_URL = pathToFileURL(join(SCRIPTS, "lib-gsc-queue.mjs")).href
const H = 3600_000
const T0 = Date.parse("2026-12-11T00:00:00Z")

let root
before(() => { root = mkdtempSync(join(tmpdir(), "gsc-queue-test-")) })
after(() => { rmSync(root, { recursive: true, force: true }) })
let n = 0
const fresh = () => { const d = join(root, `q${++n}`); mkdirSync(d, { recursive: true }); return d }

const P = "sc-domain:example.com"
const u = (i) => `https://example.com/p${i}`

/* ── 纯函数 ───────────────────────────────────────────────────── */

test("normalizeUrl 去掉 #片段、补根斜杠，拒绝非 http(s)", () => {
  assert.equal(normalizeUrl("https://Example.com/a#x"), "https://example.com/a")
  assert.equal(normalizeUrl("https://example.com"), "https://example.com/")
  assert.throws(() => normalizeUrl("ftp://example.com/a"))
  assert.throws(() => normalizeUrl("not a url"))
})

test("parsePriority 支持档位名与 0–100 数字，非法值报错", () => {
  assert.equal(parsePriority("urgent"), 90)
  assert.equal(parsePriority("HIGH"), 70)
  assert.equal(parsePriority(undefined), 50)
  assert.equal(parsePriority("77"), 77)
  assert.equal(parsePriority(500), 100)
  assert.throws(() => parsePriority("whatever"))
})

test("addEntries：新增、合并（来源并集、优先级取大）、缺 property 报错", () => {
  const st = emptyState()
  let r = addEntries(st, [{ url: u(1) }], { property: P, source: "lineA", priority: "low", now: T0 })
  assert.deepEqual(r.map((x) => x.action), ["added"])
  r = addEntries(st, [{ url: u(1) + "#frag" }], { property: P, source: "lineB", priority: "high", now: T0 + 1000 })
  assert.deepEqual(r.map((x) => x.action), ["merged"])
  const e = st.entries[u(1)]
  assert.equal(e.priority, 70)
  assert.deepEqual(e.sources, ["lineA", "lineB"])
  assert.equal(Object.keys(st.entries).length, 1)
  r = addEntries(st, [{ url: u(2) }], { source: "x", now: T0 })
  assert.equal(r[0].action, "error")
  assert.match(r[0].reason, /property/)
})

test("addEntries：已请求的地址冷却期内不再入队，过期或 resubmit 才重新入队", () => {
  const st = emptyState()
  recordSubmission(st, { url: u(1), property: P, source: "old", at: new Date(T0 - 2 * H).toISOString() })
  let r = addEntries(st, [{ url: u(1) }], { property: P, now: T0 })
  assert.equal(r[0].action, "skipped")
  assert.equal(r[0].reason, "requested-recently")
  r = addEntries(st, [{ url: u(1) }], { property: P, now: T0 + 15 * 24 * H })
  assert.equal(r[0].action, "requeued")
  assert.equal(st.entries[u(1)].status, "pending")
  const st2 = emptyState()
  recordSubmission(st2, { url: u(1), property: P, at: new Date(T0).toISOString() })
  r = addEntries(st2, [{ url: u(1) }], { property: P, now: T0 + H, resubmit: true })
  assert.equal(r[0].action, "requeued")
})

test("addEntries：刚确认收录的地址 24 小时内跳过", () => {
  const st = emptyState()
  addEntries(st, [{ url: u(1) }], { property: P, now: T0 })
  st.entries[u(1)].lastInspect = { at: new Date(T0).toISOString() }
  assert.equal(applyInspect(st, u(1), { ok: true, indexed: true, verdict: "PASS" }, T0 + 1000), true)
  assert.equal(addEntries(st, [{ url: u(1) }], { property: P, now: T0 + H })[0].reason, "indexed-recently")
  assert.equal(addEntries(st, [{ url: u(1) }], { property: P, now: T0 + 25 * H })[0].action, "requeued")
})

test("pendingOrder：优先级高的在前，同级先到先得，退避中的不算可提交", () => {
  const st = emptyState()
  addEntries(st, [{ url: u(1), priority: "low" }, { url: u(2), priority: "high" }, { url: u(3), priority: "high" }, { url: u(4) }], { property: P, now: T0 })
  assert.deepEqual(pendingOrder(st, T0).map((e) => e.url), [u(2), u(3), u(4), u(1)])
  st.entries[u(2)].nextAttemptAt = new Date(T0 + H).toISOString()
  assert.deepEqual(pendingOrder(st, T0, { eligibleOnly: true }).map((e) => e.url), [u(3), u(4), u(1)])
  assert.equal(pendingOrder(st, T0 + 2 * H, { eligibleOnly: true }).length, 4)
})

test("windowStats：滚动 24 小时、满了之后下个名额 = 第 (已用-上限) 早那条 + 24h", () => {
  const st = emptyState()
  const at = (h) => new Date(T0 - h * H).toISOString()
  for (const [i, h] of [[1, 30], [2, 20], [3, 10], [4, 5]]) st.ledger.push({ at: at(h), url: u(i), property: P, source: "s" })
  let s = windowStats(st, T0, { limit: 3 })
  assert.equal(s.used, 3) // 30 小时前那条已滚出
  assert.equal(s.remaining, 0)
  assert.equal(s.nextSlotAt, T0 - 20 * H + 24 * H)
  assert.equal(s.canSubmit, false)
  assert.equal(s.openAt, T0 + 4 * H)
  s = windowStats(st, T0, { limit: 4 })
  assert.equal(s.remaining, 1)
  assert.equal(s.canSubmit, true)
  assert.equal(s.openAt, T0)
})

test("windowStats：闸门关着时即使有名额也不能提交，到点自动开", () => {
  const st = emptyState()
  st.gate = { blockedUntil: new Date(T0 + 2 * H).toISOString(), reason: "quota" }
  let s = windowStats(st, T0, { limit: 6 })
  assert.equal(s.remaining, 6)
  assert.equal(s.canSubmit, false)
  assert.equal(s.blocked.reason, "quota")
  assert.equal(s.openAt, T0 + 2 * H)
  s = windowStats(st, T0 + 3 * H, { limit: 6 })
  assert.equal(s.canSubmit, true)
})

test("quotaBlockUntil：有账本等最早一条滚出窗口，没账本先停几小时，都带安全余量", () => {
  const st = emptyState()
  assert.equal(quotaBlockUntil(st, T0, { limit: 6 }), T0 + DEFAULTS.noLedgerBlockHours * H + DEFAULTS.windowMarginMs)
  st.ledger.push({ at: new Date(T0 - 10 * H).toISOString() }, { at: new Date(T0 - 3 * H).toISOString() })
  assert.equal(quotaBlockUntil(st, T0, { limit: 6 }), T0 + 14 * H + DEFAULTS.windowMarginMs)
  assert.equal(quotaBlockUntil(st, T0, { limit: 2 }), T0 - 10 * H + 24 * H + DEFAULTS.windowMarginMs)
})

test("dailyLimitOf：环境变量 > 状态里的设置 > 缺省 6", () => {
  const st = emptyState()
  assert.equal(dailyLimitOf(st, {}), 6)
  st.settings.dailyLimit = 9
  assert.equal(dailyLimitOf(st, {}), 9)
  assert.equal(dailyLimitOf(st, { GSC_QUEUE_DAILY_LIMIT: "3" }), 3)
})

test("recordSubmission / importLegacyState：账本不重复记，旧的请求进去重历史", () => {
  const st = emptyState()
  const at = new Date(T0 - H).toISOString()
  assert.equal(recordSubmission(st, { url: u(1), property: P, at }).ledgerAdded, true)
  assert.equal(recordSubmission(st, { url: u(1), property: P, at }).ledgerAdded, false)
  assert.equal(st.ledger.length, 1)
  const legacy = { property: P, urls: {
    [u(2)]: { status: "requested", checkedAt: new Date(T0 - 2 * H).toISOString() },
    [u(3)]: { status: "indexed", checkedAt: new Date(T0 - 2 * H).toISOString() },
    [u(4)]: { status: "requested", checkedAt: new Date(T0 - 20 * 24 * H).toISOString() },
  } }
  assert.equal(importLegacyState(st, legacy, { now: T0 }), 1)
  assert.equal(st.entries[u(2)].status, "requested")
  assert.equal(st.entries[u(3)], undefined)
  assert.equal(st.entries[u(4)], undefined)
})

test("compact：清掉过期的已完成条目和账本，待办不动", () => {
  const st = emptyState()
  addEntries(st, [{ url: u(1) }, { url: u(2) }], { property: P, now: T0 })
  st.entries[u(2)].status = "requested"
  st.entries[u(2)].updatedAt = new Date(T0 - 40 * 24 * H).toISOString()
  st.ledger.push({ at: new Date(T0 - 100 * H).toISOString() }, { at: new Date(T0 - H).toISOString() })
  compact(st, T0)
  assert.deepEqual(Object.keys(st.entries), [u(1)])
  assert.equal(st.ledger.length, 1)
})

test("resolveProperty：URL 前缀资源优先，网域资源取最长后缀，推不出来返回 null", () => {
  const sites = ["sc-domain:example.com", "https://sub.example.com/", "sc-domain:other.org"]
  assert.equal(resolveProperty("https://sub.example.com/a", sites), "https://sub.example.com/")
  assert.equal(resolveProperty("https://www.example.com/a", sites), "sc-domain:example.com")
  assert.equal(resolveProperty("https://example.org/a", sites), null)
  assert.equal(resolveProperty("https://notexample.com/a", sites), null)
})

/* ── 状态文件与锁 ─────────────────────────────────────────────── */

test("损坏的队列文件不会被悄悄重置", async () => {
  const dir = fresh()
  writeFileSync(join(dir, "queue.json"), "{ not json")
  assert.throws(() => loadState(dir), /队列文件损坏/)
  await assert.rejects(() => enqueue(dir, [{ url: u(1) }], { property: P }), /队列文件损坏/)
})

test("陈旧的锁（持有进程已死）会被接管，活着的持有者不会被抢", async () => {
  const dir = fresh()
  const lockDir = join(dir, "x.lock")
  mkdirSync(lockDir, { recursive: true })
  writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: 2 ** 22 + 12345, token: "dead", at: new Date().toISOString() }))
  const taken = await acquireLock(lockDir, { staleMs: 60_000, waitMs: 1000 })
  assert.ok(taken, "死进程的锁应当被接管")
  assert.equal(await acquireLock(lockDir, { staleMs: 60_000, waitMs: 0 }), null, "活着的持有者不能被抢")
  taken.release()
  const again = await acquireLock(lockDir, { staleMs: 60_000, waitMs: 0 })
  assert.ok(again)
  again.release()
})

/* ── 多进程并发入队 ───────────────────────────────────────────── */

test("多进程同时入队：不丢条目、同一地址只有一条、来源取并集、优先级取大", async () => {
  const dir = fresh()
  const script = join(root, "add-worker.mjs")
  writeFileSync(script, `
import { enqueue } from ${JSON.stringify(LIB_URL)}
const [dir, idx] = [process.argv[2], Number(process.argv[3])]
// 每个进程交 30 条：前 20 条大家共有（制造冲突），后 10 条各自独有
const items = []
for (let i = 0; i < 20; i++) items.push({ url: "https://example.com/shared" + i })
for (let i = 0; i < 10; i++) items.push({ url: "https://example.com/own" + idx + "-" + i })
const pr = ["low", "normal", "high", "urgent"][idx % 4]
await enqueue(dir, items, { property: "sc-domain:example.com", source: "line" + idx, priority: pr })
`)
  const N = 8
  const codes = await Promise.all(Array.from({ length: N }, (_, i) => new Promise((res) => {
    const c = spawn(process.execPath, [script, dir, String(i)], { stdio: "inherit" })
    c.on("close", res)
  })))
  assert.deepEqual(codes, Array(N).fill(0))
  const st = loadState(dir)
  assert.equal(Object.keys(st.entries).length, 20 + N * 10, "共享的 20 条不重复，各自独有的都在")
  assert.equal(new Set(Object.values(st.entries).map((e) => e.seq)).size, 20 + N * 10, "seq 不重复")
  for (let i = 0; i < 20; i++) {
    const e = st.entries[`https://example.com/shared${i}`]
    assert.equal(e.sources.length, N, "共享条目合并了全部来源")
    assert.equal(e.priority, 90, "优先级取最大")
  }
  assert.equal(st.entries["https://example.com/own1-0"].priority, 50)
  assert.ok(!existsSync(join(dir, "state.lock")), "状态锁已释放")
})

/* ── drain 编排（注入假依赖和假时钟）──────────────────────────────── */

function fakeDriver({ script = {}, calls = [] } = {}) {
  return async ({ property, urls }) => {
    calls.push({ property, urls: [...urls] })
    const results = {}
    for (const url of urls) {
      const r = script[url] ?? { status: "requested" }
      results[url] = { ...r }
      if (r.status === "quota-stopped") break
      if (r.status === "failed" && r.error === "gsc-service-error") break
    }
    return { results, exitCode: 0 }
  }
}

async function seed(dir, items, opts = {}) {
  await enqueue(dir, items, { property: P, source: "t", now: T0, ...opts })
}

test("drain：先 inspect，已收录的出队不占额度，其余按优先级提交并记账", async () => {
  const dir = fresh()
  await seed(dir, [{ url: u(1), priority: "low" }, { url: u(2), priority: "urgent" }, { url: u(3), priority: "high" }, { url: u(4) }])
  const calls = []
  const inspected = []
  const res = await drain({
    dir, now: () => T0, env: { GSC_QUEUE_DAILY_LIMIT: "2" }, runDriver: fakeDriver({ calls }),
    inspect: async (e) => { inspected.push(e.url); return { ok: true, indexed: e.url === u(2), verdict: e.url === u(2) ? "PASS" : "NEUTRAL" } },
  })
  assert.deepEqual(res.indexed, [u(2)])
  assert.deepEqual(res.requested, [u(3), u(4)], "u2 收录出队不占额度；剩下两个名额给 high 和 normal")
  assert.deepEqual(calls.map((c) => c.urls), [[u(3), u(4)]])
  assert.equal(res.stopReason, "window-full")
  const st = loadState(dir)
  assert.equal(st.entries[u(2)].status, "indexed")
  assert.equal(st.entries[u(1)].status, "pending")
  assert.equal(st.ledger.length, 2)
  assert.ok(!existsSync(join(dir, "drain.lock")), "消费者锁已释放")
})

test("drain：窗口满了不碰驱动，只顺手 inspect 清理已收录的待办", async () => {
  const dir = fresh()
  await withState(dir, (st) => { for (let i = 0; i < 6; i++) st.ledger.push({ at: new Date(T0 - (5 + i) * H).toISOString(), url: u(100 + i), property: P, source: "x" }) })
  await seed(dir, [{ url: u(1) }, { url: u(2) }, { url: u(3) }])
  let driverCalls = 0
  const res = await drain({
    dir, now: () => T0, env: {}, runDriver: async () => { driverCalls++; return { results: {} } },
    inspect: async (e) => ({ ok: true, indexed: e.url === u(2), verdict: "x" }),
  })
  assert.equal(driverCalls, 0)
  assert.equal(res.stopReason, "window-full")
  assert.deepEqual(res.indexed, [u(2)])
  assert.equal(loadState(dir).entries[u(2)].status, "indexed")
  assert.equal(loadState(dir).entries[u(1)].status, "pending")
  assert.ok(res.stats.nextSlotAt > T0)
})

test("drain：撞配额后闸门关到下个窗口，之后的调用不空转，到点再开", async () => {
  const dir = fresh()
  let clock = T0
  await withState(dir, (st) => {
    st.ledger.push({ at: new Date(T0 - 20 * H).toISOString(), url: u(100), property: P, source: "x" })
  })
  await seed(dir, [{ url: u(1), priority: "high" }, { url: u(2) }, { url: u(3) }])
  const calls = []
  const driver = fakeDriver({ calls, script: { [u(2)]: { status: "quota-stopped" } } })
  const env = { GSC_QUEUE_DAILY_LIMIT: "6" }
  let res = await drain({ dir, now: () => clock, env, runDriver: driver, noInspect: true })
  assert.deepEqual(res.requested, [u(1)])
  assert.equal(res.stopReason, "quota")
  let st = loadState(dir)
  assert.equal(st.entries[u(2)].status, "pending", "撞限的条目留在队列里，不丢")
  assert.equal(st.gate.reason, "quota")
  const opens = Date.parse(st.gate.blockedUntil)
  assert.equal(opens, T0 - 20 * H + 24 * H + DEFAULTS.windowMarginMs, "闸门开到账本里最早一条滚出窗口之后")

  const before = calls.length
  res = await drain({ dir, now: () => clock + H, env, runDriver: driver, noInspect: true })
  assert.equal(calls.length, before, "闸门关着不再起驱动")
  assert.equal(res.stopReason, "blocked:quota")

  clock = opens + 1000
  res = await drain({ dir, now: () => clock, env, runDriver: fakeDriver({ calls }), noInspect: true })
  assert.deepEqual(res.requested, [u(2), u(3)])
  assert.equal(res.stopReason, "queue-empty")
})

test("drain：反滥用限流（service-error）只冷却不计失败次数，条目留着", async () => {
  const dir = fresh()
  await seed(dir, [{ url: u(1) }, { url: u(2) }])
  const res = await drain({
    dir, now: () => T0, env: {}, noInspect: true,
    runDriver: fakeDriver({ script: { [u(1)]: { status: "failed", error: "gsc-service-error" } } }),
  })
  assert.equal(res.stopReason, "service-error")
  const st = loadState(dir)
  assert.equal(st.entries[u(1)].attempts, 0)
  assert.equal(st.entries[u(1)].status, "pending")
  assert.equal(st.gate.reason, "service-error")
  assert.equal(Date.parse(st.gate.blockedUntil), T0 + DEFAULTS.serviceCooldownMin * 60_000)
  assert.equal(st.ledger.length, 0, "没成功就不占额度")
})

test("drain：普通失败按次数退避，达到上限转 failed 等人工 retry", async () => {
  const dir = fresh()
  await seed(dir, [{ url: u(1) }])
  const driver = fakeDriver({ script: { [u(1)]: { status: "failed", error: "verdict-not-recognized" } } })
  let clock = T0
  for (let k = 1; k <= DEFAULTS.maxAttempts; k++) {
    const res = await drain({ dir, now: () => clock, env: {}, noInspect: true, runDriver: driver })
    const e = loadState(dir).entries[u(1)]
    assert.equal(e.attempts, k)
    assert.equal(res.failed.length, 1)
    if (k < DEFAULTS.maxAttempts) {
      assert.equal(e.status, "pending")
      assert.equal(Date.parse(e.nextAttemptAt), clock + k * DEFAULTS.retryBackoffMin * 60_000)
      const again = await drain({ dir, now: () => clock, env: {}, noInspect: true, runDriver: driver })
      assert.equal(again.stopReason, "queue-empty", "退避期内不会被再次拿去提交")
      clock = Date.parse(e.nextAttemptAt) + 1000
    } else {
      assert.equal(e.status, "failed")
    }
  }
})

test("drain：没有权限这类永久错误直接转 failed", async () => {
  const dir = fresh()
  await seed(dir, [{ url: u(1) }])
  await drain({ dir, now: () => T0, env: {}, noInspect: true, runDriver: fakeDriver({ script: { [u(1)]: { status: "failed", error: "该账号在 sc-domain:x 上没有权限" } } }) })
  assert.equal(loadState(dir).entries[u(1)].status, "failed")
})

test("drain：严格按全局优先级分块，同一资源连续的才合并成一块", async () => {
  const dir = fresh()
  await withState(dir, (st) => {
    addEntries(st, [{ url: "https://a.test/1", property: "sc-domain:a.test", priority: 90 }, { url: "https://b.test/1", property: "sc-domain:b.test", priority: 80 },
      { url: "https://a.test/2", property: "sc-domain:a.test", priority: 70 }, { url: "https://a.test/3", property: "sc-domain:a.test", priority: 60 }], { source: "t", now: T0 })
  })
  const calls = []
  await drain({ dir, now: () => T0, env: {}, noInspect: true, runDriver: fakeDriver({ calls }) })
  assert.deepEqual(calls.map((c) => [c.property, c.urls]), [
    ["sc-domain:a.test", ["https://a.test/1"]],
    ["sc-domain:b.test", ["https://b.test/1"]],
    ["sc-domain:a.test", ["https://a.test/2", "https://a.test/3"]],
  ])
})

test("drain：API inspect 连续失败就本轮停用，浏览器侧照常提交", async () => {
  const dir = fresh()
  await seed(dir, [{ url: u(1) }, { url: u(2) }, { url: u(3) }, { url: u(4) }, { url: u(5) }])
  let calls = 0
  const res = await drain({
    dir, now: () => T0, env: {}, runDriver: fakeDriver(), inspect: async () => { calls++; return { ok: false, error: "no credential" } },
  })
  assert.equal(calls, DEFAULTS.inspectFailureLimit)
  assert.equal(res.requested.length, 5)
})

test("drain：驱动抛异常记失败并停下；一条结果都没有也不原地打转", async () => {
  const dir = fresh()
  await seed(dir, [{ url: u(1) }, { url: u(2) }])
  let res = await drain({ dir, now: () => T0, env: {}, noInspect: true, runDriver: async () => { throw new Error("boom") } })
  assert.equal(res.stopReason, "driver-crash")
  assert.equal(loadState(dir).entries[u(1)].attempts, 1)
  res = await drain({ dir, now: () => T0 + 10 * H, env: {}, noInspect: true, runDriver: async () => ({ results: {}, exitCode: 0 }) })
  assert.equal(res.stopReason, "driver-no-result")
})

test("drain：--max 限制本轮条数；dry-run 只演练不动队列", async () => {
  const dir = fresh()
  await seed(dir, [{ url: u(1) }, { url: u(2) }, { url: u(3) }])
  const dry = await drain({ dir, now: () => T0, env: {}, dryRun: true })
  assert.equal(dry.status, "dry-run")
  assert.deepEqual(dry.plan, [u(1), u(2), u(3)])
  assert.equal(loadState(dir).ledger.length, 0)
  const res = await drain({ dir, now: () => T0, env: {}, noInspect: true, maxRequests: 2, runDriver: fakeDriver() })
  assert.equal(res.requested.length, 2)
  assert.equal(res.stopReason, "max-requests")
})

test("drain：同进程两个消费者同时来，只有一个干活，另一个返回 busy，且不超额不重复", async () => {
  const dir = fresh()
  await seed(dir, Array.from({ length: 10 }, (_, i) => ({ url: u(i) })))
  const submitted = []
  const slow = async ({ urls }) => { await new Promise((r) => setTimeout(r, 150)); submitted.push(...urls); return { results: Object.fromEntries(urls.map((x) => [x, { status: "requested" }])), exitCode: 0 } }
  const env = { GSC_QUEUE_DAILY_LIMIT: "4" }
  const [a, b] = await Promise.all([
    drain({ dir, now: () => T0, env, noInspect: true, runDriver: slow }),
    drain({ dir, now: () => T0, env, noInspect: true, runDriver: slow }),
  ])
  assert.deepEqual([a.status, b.status].sort(), ["busy", "ok"])
  assert.equal(submitted.length, 4)
  assert.equal(new Set(submitted).size, 4)
  assert.equal(loadState(dir).ledger.length, 4)
})

test("drain：消费过程中别的进程新加了更高优先级的条目，下一块会先拿它", async () => {
  const dir = fresh()
  await seed(dir, [{ url: u(1) }, { url: u(2) }, { url: u(3) }])
  const order = []
  let injected = false
  const driver = async ({ urls }) => {
    order.push(...urls)
    if (!injected) { injected = true; await enqueue(dir, [{ url: u(99), priority: "urgent" }], { property: P, source: "late", now: T0 }) }
    return { results: Object.fromEntries(urls.map((x) => [x, { status: "requested" }])), exitCode: 0 }
  }
  // 上限 3，第一块只取一条（不同 property 隔开）：用不同 property 制造多块
  await withState(dir, (st) => { st.entries[u(2)].property = "sc-domain:two.test"; st.entries[u(3)].property = "sc-domain:three.test" })
  await drain({ dir, now: () => T0, env: { GSC_QUEUE_DAILY_LIMIT: "4" }, noInspect: true, runDriver: driver })
  assert.equal(order[0], u(1))
  assert.equal(order[1], u(99), "新来的 urgent 排到剩余待办前面")
})

/* ── CLI ──────────────────────────────────────────────────────── */

async function withEnvDir(dir, fn) {
  const old = { d: process.env.GSC_QUEUE_DIR, l: process.env.GSC_QUEUE_DAILY_LIMIT, i: process.env.GSC_QUEUE_NO_INSPECT }
  process.env.GSC_QUEUE_DIR = dir
  delete process.env.GSC_QUEUE_DAILY_LIMIT
  try { return await fn() } finally {
    for (const [k, v] of [["GSC_QUEUE_DIR", old.d], ["GSC_QUEUE_DAILY_LIMIT", old.l], ["GSC_QUEUE_NO_INSPECT", old.i]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v
    }
  }
}

test("CLI：add --no-drain / status --json / set-limit / record / remove / retry", async () => {
  const dir = fresh()
  await withEnvDir(dir, async () => {
    const out = []
    const log = (s) => out.push(s)
    assert.equal(await queueMain(["add", "--no-drain", "--property", P, "--source", "lineX", "--priority", "high", u(1), u(2)], { log }), 0)
    assert.match(out.join("\n"), /新增 2/)
    out.length = 0
    assert.equal(await queueMain(["add", "--no-drain", "--property", P, "--source", "lineY", u(1)], { log }), 0)
    assert.match(out.join("\n"), /合并到已有待办 1/)
    out.length = 0
    assert.equal(await queueMain(["set-limit", "3"], { log }), 0)
    assert.equal(await queueMain(["record", "--url", u(7), "--property", P, "--at", new Date(Date.now() - H).toISOString()], { log }), 0)
    out.length = 0
    assert.equal(await queueMain(["status", "--json"], { log }), 0)
    const j = JSON.parse(out.join("\n"))
    assert.equal(j.quota.limit, 3)
    assert.equal(j.quota.used, 1)
    assert.equal(j.quota.remaining, 2)
    assert.equal(j.quota.canSubmitNow, true)
    assert.equal(j.counts.pending, 2)
    assert.deepEqual(j.pending[0].sources, ["lineX", "lineY"])
    assert.equal(j.pending[0].priority, 70)
    out.length = 0
    assert.equal(await queueMain(["status"], { log }), 0)
    assert.match(out.join("\n"), /已用 1\/3/)
    assert.match(out.join("\n"), new RegExp(u(1).replaceAll(".", "\\.")))
    await queueMain(["remove", u(2)], { log })
    assert.equal(loadState(dir).entries[u(2)], undefined)
    await withState(dir, (st) => { st.entries[u(1)].status = "failed" })
    await queueMain(["retry", u(1)], { log })
    assert.equal(loadState(dir).entries[u(1)].status, "pending")
  })
})

test("CLI：add 缺 property 时按已验证资源推断；推不出来的单条报错不影响其它条", async () => {
  const dir = fresh()
  await withEnvDir(dir, async () => {
    const out = []
    const { cmdAdd } = await import("../scripts/gsc-queue.mjs")
    await cmdAdd(parseCli(["add", "https://www.example.com/a", "https://nowhere.example.net/b"]), {
      dir, log: (s) => out.push(s), deps: { siteUrls: async () => ["sc-domain:example.com"] },
    })
    const st = loadState(dir)
    assert.equal(st.entries["https://www.example.com/a"].property, "sc-domain:example.com")
    assert.equal(st.entries["https://nowhere.example.net/b"], undefined)
    assert.match(out.join("\n"), /出错 1/)
  })
})

test("CLI：退出码约定（失败 1 / 额度或忙 2 / 其余 0）", () => {
  assert.equal(stopExitCode({ failed: [{}], status: "ok", stopReason: "queue-empty" }, false), 1)
  assert.equal(stopExitCode({ failed: [], status: "busy", stopReason: "busy" }, true), 2)
  assert.equal(stopExitCode({ failed: [], status: "ok", stopReason: "window-full" }, true), 2)
  assert.equal(stopExitCode({ failed: [], status: "ok", stopReason: "window-full" }, false), 0)
  assert.equal(stopExitCode({ failed: [], status: "ok", stopReason: "queue-empty" }, false), 0)
})

test("renderStatus：写明额度、下个名额时间、待办顺序、来源", () => {
  const dir = fresh()
  const st = emptyState()
  addEntries(st, [{ url: u(1), priority: "urgent" }, { url: u(2) }], { property: P, source: "lineX", now: T0 })
  for (let i = 0; i < 6; i++) st.ledger.push({ at: new Date(T0 - (4 + i) * H).toISOString(), url: u(100 + i), property: P, source: "old" })
  writeFileSync(join(dir, "queue.json"), JSON.stringify(st))
  const text = renderStatus(queueSnapshot(dir, T0, {}))
  assert.match(text, /已用 6\/6/)
  assert.match(text, /窗口：已满，下个名额/)
  assert.match(text, /最早可提交时间/)
  assert.ok(text.indexOf(u(1)) < text.indexOf(u(2)))
  assert.match(text, /来源 lineX/)
})

/* ── 老入口 gsc-request-indexing.mjs 与 worker ─────────────────── */

function fakeWorker() {
  const p = join(root, "fake-worker.mjs")
  if (!existsSync(p)) {
    writeFileSync(p, `
import { readFileSync, writeFileSync, appendFileSync } from "node:fs"
import { verifyWorkerToken } from ${JSON.stringify(LIB_URL)}
const a = process.argv.slice(2)
const get = (k) => a[a.indexOf(k) + 1]
if (!verifyWorkerToken(process.env)) { console.error("worker 令牌无效"); process.exit(9) }
const urls = readFileSync(get("--urls"), "utf8").split("\\n").filter(Boolean)
await new Promise((r) => setTimeout(r, 120))
const quotaAfter = process.env.FAKE_QUOTA_AFTER === undefined ? Infinity : Number(process.env.FAKE_QUOTA_AFTER)
const st = { property: get("--property"), urls: {} }
let done = 0, code = 0
for (const url of urls) {
  if (done >= quotaAfter) { st.urls[url] = { status: "quota-stopped", checkedAt: new Date().toISOString() }; code = 2; break }
  appendFileSync(process.env.FAKE_LOG, url + "\\n")
  st.urls[url] = { status: "requested", checkedAt: new Date().toISOString() }
  done++
}
writeFileSync(get("--state"), JSON.stringify(st))
process.exit(code)
`)
  }
  return p
}

function runScript(script, args, env) {
  return spawnSync(process.execPath, [join(SCRIPTS, script), ...args], { encoding: "utf8", env: { ...process.env, GSC_QUEUE_NO_INSPECT: "1", ...env } })
}

test("老入口：不带令牌直接跑（含伪造令牌）一律走队列路径，不会起浏览器", () => {
  const dir = fresh()
  const env = { GSC_QUEUE_DIR: dir, GSC_QUEUE_TMP: join(root, "tmp-a") }
  let r = runScript("gsc-request-indexing.mjs", ["--property", P, "--dry-run", u(1), u(2)], env)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /走全机统一队列/)
  r = runScript("gsc-request-indexing.mjs", ["--property", P, "--dry-run", u(1)], { ...env, GSC_QUEUE_WORKER_TOKEN: "forged" })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /走全机统一队列/)
  assert.equal(existsSync(join(dir, "queue.json")), false, "dry-run 不动队列")
  assert.equal(verifyWorkerToken({ GSC_QUEUE_WORKER_TOKEN: "forged", GSC_QUEUE_DIR: dir }), false)
})

test("老入口：入队、顺带消费、结局写回 --state、额度满了之后只排队并返回退出码 2", () => {
  const dir = fresh()
  const log = join(root, "submitted-a.log")
  const state = join(root, "legacy-a.json")
  const env = { GSC_QUEUE_DIR: dir, GSC_QUEUE_TMP: join(root, "tmp-b"), GSC_QUEUE_DRIVER_SCRIPT: fakeWorker(), FAKE_LOG: log, GSC_QUEUE_DAILY_LIMIT: "2" }
  let r = runScript("gsc-request-indexing.mjs", ["--property", P, "--state", state, "--source", "lineA", "--priority", "high", u(1), u(2), u(3)], env)
  assert.equal(r.status, 2, r.stdout + r.stderr)
  let legacy = JSON.parse(readFileSync(state, "utf8"))
  assert.equal(legacy.urls[u(1)].status, "requested")
  assert.equal(legacy.urls[u(2)].status, "requested")
  assert.equal(legacy.urls[u(3)].status, "quota-stopped")
  assert.equal(legacy.urls[u(3)].queued, true)
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [u(1), u(2)])
  assert.match(r.stdout, /仍在排队: 1/)

  // 另一条任务线再来：窗口已满，只入队，不起 worker，已经排队的 u3 优先级按较大者合并
  r = runScript("gsc-request-indexing.mjs", ["--property", P, "--state", join(root, "legacy-b.json"), "--source", "lineB", "--priority", "urgent", u(3), u(4)], env)
  assert.equal(r.status, 2, r.stdout + r.stderr)
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [u(1), u(2)], "窗口已满，没有再提交任何东西")
  const st = loadState(dir)
  assert.equal(st.entries[u(3)].priority, 90)
  assert.deepEqual(st.entries[u(3)].sources, ["lineA", "lineB"])
  assert.equal(st.ledger.length, 2)
  assert.equal(JSON.parse(readFileSync(join(root, "legacy-b.json"), "utf8")).urls[u(4)].status, "quota-stopped")

  // 重复请求已提交的地址：近期已请求过，直接按 requested 返回，不重复入队
  r = runScript("gsc-request-indexing.mjs", ["--property", P, "--state", join(root, "legacy-c.json"), u(1)], env)
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(JSON.parse(readFileSync(join(root, "legacy-c.json"), "utf8")).urls[u(1)].status, "requested")
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [u(1), u(2)])
})

test("老入口：别的消费者正在跑时只入队（退出码 2），不起第二个浏览器", async () => {
  const dir = fresh()
  const log = join(root, "submitted-busy.log")
  const lock = await acquireLock(join(dir, "drain.lock"), { staleMs: 60_000, waitMs: 0 })
  assert.ok(lock)
  try {
    const env = { GSC_QUEUE_DIR: dir, GSC_QUEUE_TMP: join(root, "tmp-c"), GSC_QUEUE_DRIVER_SCRIPT: fakeWorker(), FAKE_LOG: log }
    const r = spawnSync(process.execPath, [join(SCRIPTS, "gsc-request-indexing.mjs"), "--property", P, "--state", join(root, "legacy-busy.json"), u(1)], { encoding: "utf8", env: { ...process.env, GSC_QUEUE_NO_INSPECT: "1", ...env } })
    assert.equal(r.status, 2, r.stdout + r.stderr)
    assert.match(r.stdout, /另一个消费者正在处理/)
    assert.equal(existsSync(log), false)
    assert.equal(loadState(dir).entries[u(1)].status, "pending")
    assert.equal(JSON.parse(readFileSync(join(root, "legacy-busy.json"), "utf8")).urls[u(1)].status, "queued")
  } finally { lock.release() }
})

test("多进程同时消费：只有一个跑 worker，总提交数不超上限，没有重复提交", async () => {
  const dir = fresh()
  const log = join(root, "submitted-multi.log")
  await seed(dir, Array.from({ length: 12 }, (_, i) => ({ url: u(i) })), { now: Date.now() })
  const env = { ...process.env, GSC_QUEUE_DIR: dir, GSC_QUEUE_TMP: join(root, "tmp-d"), GSC_QUEUE_DRIVER_SCRIPT: fakeWorker(), FAKE_LOG: log, GSC_QUEUE_DAILY_LIMIT: "5", GSC_QUEUE_NO_INSPECT: "1" }
  const codes = await Promise.all(Array.from({ length: 4 }, () => new Promise((res) => {
    const c = spawn(process.execPath, [join(SCRIPTS, "gsc-queue.mjs"), "drain"], { env, stdio: "ignore" })
    c.on("close", res)
  })))
  assert.ok(codes.every((c) => c === 0 || c === 2), `退出码应只有 0/2：${codes}`)
  const lines = readFileSync(log, "utf8").trim().split("\n")
  assert.equal(lines.length, 5, "提交条数 = 上限")
  assert.equal(new Set(lines).size, 5, "没有重复提交")
  const st = loadState(dir)
  assert.equal(st.ledger.length, 5)
  assert.equal(Object.values(st.entries).filter((e) => e.status === "requested").length, 5)
  assert.equal(Object.values(st.entries).filter((e) => e.status === "pending").length, 7)
})

test("worker 带有效令牌才干活：消费者拿着令牌起 worker，fake worker 校验通过并写出结果", async () => {
  const dir = fresh()
  const log = join(root, "submitted-token.log")
  await seed(dir, [{ url: u(1) }], { now: Date.now() })
  const env = { ...process.env, GSC_QUEUE_DIR: dir, GSC_QUEUE_TMP: join(root, "tmp-e"), GSC_QUEUE_DRIVER_SCRIPT: fakeWorker(), FAKE_LOG: log, GSC_QUEUE_NO_INSPECT: "1" }
  const r = spawnSync(process.execPath, [join(SCRIPTS, "gsc-queue.mjs"), "drain"], { env, encoding: "utf8" })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /已请求 1/)
  // 令牌只在消费者持锁期间有效：锁释放后同一个令牌立刻失效
  assert.equal(verifyWorkerToken({ GSC_QUEUE_WORKER_TOKEN: "anything", GSC_QUEUE_DIR: dir }), false)
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [u(1)])
})

test("消费者被 SIGTERM 打断：杀掉 worker，已经提交成功的补记进账本，锁变陈旧可被接管", async () => {
  const dir = fresh()
  const pidFile = join(root, "hang-worker.pid")
  const hang = join(root, "fake-worker-hang.mjs")
  writeFileSync(hang, `
import { readFileSync, writeFileSync } from "node:fs"
import { verifyWorkerToken } from ${JSON.stringify(LIB_URL)}
const a = process.argv.slice(2)
const get = (k) => a[a.indexOf(k) + 1]
if (!verifyWorkerToken(process.env)) process.exit(9)
const urls = readFileSync(get("--urls"), "utf8").split("\\n").filter(Boolean)
writeFileSync(get("--state"), JSON.stringify({ property: get("--property"), urls: { [urls[0]]: { status: "requested", checkedAt: new Date().toISOString() } } }))
writeFileSync(process.env.FAKE_PID_FILE, String(process.pid))
await new Promise((r) => setTimeout(r, 60000))
`)
  await seed(dir, [{ url: u(1) }, { url: u(2) }, { url: u(3) }], { now: Date.now() })
  const env = { ...process.env, GSC_QUEUE_DIR: dir, GSC_QUEUE_TMP: join(root, "tmp-sig"), GSC_QUEUE_DRIVER_SCRIPT: hang, FAKE_PID_FILE: pidFile, GSC_QUEUE_NO_INSPECT: "1" }
  const child = spawn(process.execPath, [join(SCRIPTS, "gsc-queue.mjs"), "drain"], { env, stdio: "ignore" })
  const closed = new Promise((res) => child.on("close", (code, sig) => res({ code, sig })))
  for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50))
  assert.ok(existsSync(pidFile), "worker 应当已经起来并写出 pid")
  const workerPid = Number(readFileSync(pidFile, "utf8"))
  child.kill("SIGTERM")
  const { code } = await closed
  assert.equal(code, 143)
  await new Promise((r) => setTimeout(r, 200))
  assert.throws(() => process.kill(workerPid, 0), "worker 应当已被杀掉")
  const st = loadState(dir)
  assert.equal(st.entries[u(1)].status, "requested", "被打断前已经提交成功的要补记")
  assert.equal(st.ledger.length, 1)
  assert.equal(st.entries[u(2)].status, "pending")
  const lock = await acquireLock(join(dir, "drain.lock"), { staleMs: 60_000, waitMs: 0 })
  assert.ok(lock, "消费者进程已死，锁应当可接管")
  lock.release()
})

test("legacyRecordFor：队列结局映射回老状态文件的状态词", () => {
  const stats = { blocked: null, remaining: 3 }
  const iso = (ms) => new Date(ms).toISOString()
  assert.equal(legacyRecordFor({ status: "requested", requestedAt: iso(T0) }, stats).status, "requested")
  assert.equal(legacyRecordFor({ status: "indexed", indexedAt: iso(T0) }, stats).status, "indexed")
  assert.equal(legacyRecordFor({ status: "failed", lastError: "x" }, stats).status, "failed")
  assert.equal(legacyRecordFor(undefined, stats).status, "failed")
  assert.equal(legacyRecordFor({ status: "pending" }, { blocked: { until: 1 }, remaining: 3 }).status, "quota-stopped")
  assert.equal(legacyRecordFor({ status: "pending" }, { blocked: null, remaining: 0 }).status, "quota-stopped")
  assert.equal(legacyRecordFor({ status: "pending" }, stats).status, "queued")
  // 本次运行内留下的失败算失败；更早留下的错误只当排队备注
  assert.equal(legacyRecordFor({ status: "pending", lastError: "boom", updatedAt: iso(T0 + 10) }, stats, { runStartMs: T0 }).status, "failed")
  assert.equal(legacyRecordFor({ status: "pending", lastError: "boom", updatedAt: iso(T0 - 10) }, stats, { runStartMs: T0 }).status, "queued")
})

test("queueDir：GSC_QUEUE_DIR 优先，其次 RANKUP_HOME/state/gsc-queue", () => {
  assert.equal(queueDir({ GSC_QUEUE_DIR: "/x/y" }), "/x/y")
  assert.equal(queueDir({ RANKUP_HOME: "/r" }), "/r/state/gsc-queue")
})

test("每日消费按站轮换，优先站先走，分两次触发仍按账本续排，已收录不占轮次", async () => {
  const dir = fresh()
  const env = { GSC_QUEUE_PRIORITY_SITES: "b.test,c.test", GSC_QUEUE_DAILY_LIMIT: "6" }
  const page = (host, id, priority) => ({ url: `https://${host}.test/${id}`, property: `sc-domain:${host}.test`, priority })
  await seed(dir, [
    ...Array.from({ length: 7 }, (_, i) => page("a", i, 100)),
    page("b", 1, 9), page("b", 2, 20), page("b", 3, 1),
    page("c", 1, 10), page("c", 2, 5),
  ])
  const opts = { dir, env, now: () => T0, runDriver: fakeDriver({ calls: [] }),
    inspect: async e => ({ ok: true, indexed: e.url === "https://b.test/2" }) }
  const plan = (await drain({ ...opts, dryRun: true })).plan
  assert.deepEqual(plan.slice(0, 3), ["https://b.test/2", "https://c.test/1", "https://a.test/0"])
  const first = await drain({ ...opts, maxRequests: 2 })
  assert.deepEqual(first.indexed, ["https://b.test/2"])
  assert.deepEqual(first.requested, ["https://c.test/1", "https://b.test/1"])
  const second = await drain(opts)
  assert.deepEqual(second.requested, ["https://a.test/0", "https://c.test/2", "https://b.test/3", "https://a.test/1"])
  assert.equal(second.stats.remaining, 0)
  assert.equal((await drain({ ...opts, now: () => T0 + 24 * H })).requested.length, 5)
})

test("GSC 登录能自动恢复，错误资源和无法恢复的登录均不能继续提交", () => {
  const base = "https://search.google.com/search-console?resource_id=sc-domain%3Aexample.com"
  let steps = 0
  const deps = { navigate: () => {}, wait: () => {}, advance: () => { steps++; return true },
    evaluate: () => steps === 2 ? "OK" : "MISSING" }
  ensureSearchBoxReady(base, deps)
  assert.equal(steps, 2)
  assert.throws(() => ensureSearchBoxReady(base, { ...deps, evaluate: () => "MISSING", advance: () => false }), /未恢复/)
  assert.throws(() => ensureSearchBoxReady(base, { ...deps, navigate: () => { throw new Error("browser unavailable") } }), /未恢复/)
})

test("登录中断只记已成功的请求，连续失败仍留在待办，恢复后只交剩下的页面", async () => {
  const dir = fresh()
  await seed(dir, [{ url: u(1) }, { url: u(2) }])
  const opts = { dir, env: {}, now: () => T0, noInspect: true }
  const partial = await drain({ ...opts, runDriver: async () => ({
    exitCode: 3, results: { [u(1)]: { status: "requested" } },
  }) })
  assert.equal(partial.stopReason, "session-unavailable")
  assert.equal(stopExitCode(partial, true), 1)
  for (let i = 0; i <= DEFAULTS.maxAttempts; i++) {
    await drain({ ...opts, runDriver: async () => ({ exitCode: 3, results: {}, crashed: "worker exited" }) })
  }
  const st = loadState(dir)
  assert.equal(st.entries[u(2)].attempts, 0)
  assert.equal(st.entries[u(2)].status, "pending")
  assert.equal(st.ledger.length, 1)
  assert.deepEqual((await drain({ ...opts, runDriver: fakeDriver({ calls: [] }) })).requested, [u(2)])
})

test("worker 先建任务组再开页并在结束时关组；窗口不可见时停下，不消耗 URL 的重试次数", async () => {
  const dir = fresh()
  const bin = join(dir, "bin"), calls = join(dir, "calls.jsonl")
  mkdirSync(bin)
  writeFileSync(join(bin, "opencli"), `#!/usr/bin/env node
const args = process.argv.slice(2)
require("node:fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, group: process.env.OPENCLI_GROUP }) + "\\n")
if (args.includes("click")) {
  console.log('{"ok":false,"error":{"message":"Native input requires a visible browser page; input was not dispatched."}}')
  process.exit(1)
}
console.log('{"ok":true,"data":"OK"}')
`, { mode: 0o755 })
  await seed(dir, [{ url: u(1) }, { url: u(2) }], { now: Date.now() })
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, GSC_QUEUE_DIR: dir, GSC_QUEUE_TMP: join(dir, "tmp"), GSC_QUEUE_NO_INSPECT: "1" }
  delete env.OPENCLI_GROUP
  spawnSync(process.execPath, [join(SCRIPTS, "gsc-queue.mjs"), "drain"], { env, cwd: dir, encoding: "utf8" })
  const seen = readFileSync(calls, "utf8").trim().split("\n").map(l => JSON.parse(l))
  const group = seen[0].args[3]
  assert.deepEqual(seen[0].args, ["browser", "group", "open", group])
  assert.deepEqual(seen.at(-1).args, ["browser", "group", "close", group])
  assert.ok(seen.slice(1).every(c => c.group === group), "建组后的每条命令都要带任务组")
  const st = loadState(dir)
  assert.deepEqual([1, 2].map(i => [st.entries[u(i)].status, st.entries[u(i)].attempts]), [["pending", 0], ["pending", 0]])
})

test("launchd 每刻钟运行，日志路径独立，日常任务只输出汇总", async () => {
  const dir = fresh()
  const agent = launchAgent(["example.com"], dir)
  assert.equal(agent.RunAtLoad, undefined)
  assert.deepEqual(agent.StartCalendarInterval.map(x => x.Minute), [0, 15, 30, 45])
  assert.equal(agent.StandardOutPath, join(dir, "Library/Logs/dev.rankup.gsc-queue-daily.log"))
  assert.equal(agent.StandardErrorPath, agent.StandardOutPath)
  assert.equal(agent.ProgramArguments.at(-1), "--run")
  assert.equal(agent.EnvironmentVariables.GSC_QUEUE_PRIORITY_SITES, "example.com")
  const env = { GSC_QUEUE_DIR: dir, GSC_QUEUE_TMP: join(dir, "tmp"), GSC_QUEUE_DRIVER_SCRIPT: fakeWorker(), FAKE_LOG: join(dir, "submitted") }
  await seed(dir, Array.from({ length: 8 }, (_, i) => ({ url: u(i) })), { now: Date.now() })
  const preview = runScript("gsc-queue-daily.mjs", ["--dry-run"], env)
  assert.equal(preview.status, 0)
  assert.equal(existsSync(env.FAKE_LOG), false)
  const first = runScript("gsc-queue-daily.mjs", ["--run"], env)
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /提交 6，已收录 0，失败 0，待办 8 → 2，剩余名额 0/)
  assert.doesNotMatch(first.stdout + first.stderr, /example\.com/)
  const again = runScript("gsc-queue-daily.mjs", ["--run"], env)
  assert.equal(again.status, 0)
  assert.match(again.stdout, /暂停至/)
  assert.equal(readFileSync(env.FAKE_LOG, "utf8").trim().split("\n").length, 6)
})

test("每日任务遇到闸门或忙锁不消费，登录失败按固定原因记录且不输出原始错误", async () => {
  const dir = fresh()
  const env = { GSC_QUEUE_DIR: dir }
  const messages = []
  const opts = { env, log: s => messages.push(s), drainFn: () => assert.fail("不应该消费") }
  assert.equal(await runDaily(opts), 0)
  await seed(dir, [{ url: u(1) }])
  const lock = await acquireLock(join(dir, "drain.lock"))
  try { assert.equal(await runDaily(opts), 0) } finally { lock.release() }
  await withState(dir, st => { st.gate = { blockedUntil: new Date(Date.now() + H).toISOString(), reason: "quota" } })
  assert.equal(await runDaily(opts), 0)
  await withState(dir, st => { st.gate = {} })
  const result = await runDaily({ ...opts, drainFn: async ({ log }) => {
    log("private browser output")
    return { stopReason: "session-unavailable", requested: [], indexed: [], failed: [] }
  } })
  assert.equal(result, 1)
  assert.match(messages.at(-1), /未恢复，下次重试/)
  assert.doesNotMatch(messages.join("\n"), /private browser output/)
})

test("资源错配只跳过故障站，登录失效才暂停两站，均不扣页面重试次数", async () => {
  const dir = fresh()
  const other = "https://other.test/ok"
  const base = "https://search.google.com/search-console?resource_id=sc-domain%3Aexample.com"
  const check = result => ensureSearchBoxReady(base, {
    navigate() {}, wait() {}, evaluate: () => result, advance: () => false,
  })
  assert.throws(() => check("PROPERTY_MISMATCH"), /资源不匹配/)
  assert.throws(() => check("MISSING"), /登录或浏览器未恢复/)
  await seed(dir, [{ url: u(1) }, { url: u(2) }, { url: other, property: "sc-domain:other.test" }])
  const calls = []
  const opts = { dir, env: {}, noInspect: true, now: () => T0 }
  const login = await drain({ ...opts, runDriver: async () => ({ exitCode: 3, results: {} }) })
  assert.equal(login.stopReason, "session-unavailable")
  assert.ok(Object.values(loadState(dir).entries).every(e => e.attempts === 0 && e.status === "pending"))
  const result = await drain({ ...opts, runDriver: async ({ property, urls }) => {
    calls.push(property)
    if (property === P) return { exitCode: 4, results: {} }
    return { exitCode: 0, results: { [urls[0]]: { status: "requested" } } }
  } })
  assert.deepEqual(calls, [P, "sc-domain:other.test"])
  assert.deepEqual(result.requested, [other])
  assert.deepEqual(result.failed.map(f => f.error), ["property-mismatch"])
  const st = loadState(dir)
  assert.deepEqual(st.ledger.map(e => e.url), [other])
  assert.deepEqual(pendingOrder(st, T0).map(e => [e.url, e.attempts]), [[u(1), 0], [u(2), 0]])
  assert.deepEqual((await drain({ ...opts, runDriver: fakeDriver({ calls: [] }) })).requested, [u(1), u(2)])
})

test("历史建议只有较长旧网址时按原输入检查，实际选中的完整网址与账本一致", async () => {
  const dir = fresh()
  const longer = "https://example.com/about-us", shorter = "https://example.com/about"
  const history = [longer]
  const selected = []
  const inspect = (title, expected) => requireInspectionTarget(expected, P, script =>
    Function("document", "location", script)(
      { querySelectorAll: () => [{ getClientRects: () => [1], innerText: title }] },
      new URL("https://search.google.com/search-console/inspect?resource_id=sc-domain%3Aexample.com")
    ))
  assert.equal(findExactThenIncludesMatch(history, shorter), -1)
  assert.equal(findExactThenIncludesMatch(["历史记录: " + longer], shorter), -1)
  assert.equal(findExactThenIncludesMatch([shorter + "?lang=en"], shorter), -1)
  assert.throws(() => inspect(longer, shorter), /网址不匹配/)
  await seed(dir, [{ url: longer }, { url: shorter }])
  const opts = { dir, env: {}, now: () => T0, noInspect: true }
  await drain({ ...opts, runDriver: async ({ urls }) => {
    const results = {}
    for (const url of urls) {
      const actual = history[findExactThenIncludesMatch(history, url)] ?? url
      inspect(actual, url)
      selected.push(actual)
      results[url] = { status: "requested" }
    }
    return { exitCode: 0, results }
  } })
  assert.deepEqual(selected, [longer, shorter])
  assert.deepEqual(loadState(dir).ledger.map(row => row.url), selected)
})

test("检查结果错页时既不记已收录也不记已提交，同站下一页仍可提交", async () => {
  const dir = fresh()
  await seed(dir, [{ url: u(1) }, { url: u(2) }])
  const result = await drain({ dir, env: {}, now: () => T0, noInspect: true, runDriver: async () => ({
    exitCode: 0, results: { [u(1)]: { status: "url-mismatch" }, [u(2)]: { status: "requested" } }
  }) })
  assert.deepEqual(result.indexed, [])
  assert.deepEqual(result.requested, [u(2)])
  const st = loadState(dir)
  assert.equal(st.entries[u(1)].status, "pending")
  assert.equal(st.entries[u(1)].attempts, 0)
  assert.equal(st.ledger.length, 1)
  assert.equal(pendingOrder(st, T0, { eligibleOnly: true }).length, 0)
  assert.equal(pendingOrder(st, T0 + H, { eligibleOnly: true }).length, 1)
})

/* ── recrawlBefore（已收录但抓取陈旧的重抓支持） ──────────────────── */

test("parseRecrawlBefore：归一化合法 ISO 时间，空值返回 null，非法值报错", () => {
  assert.equal(parseRecrawlBefore(undefined), null)
  assert.equal(parseRecrawlBefore(""), null)
  assert.equal(parseRecrawlBefore("2026-12-05T12:22:45Z"), "2026-12-05T12:22:45.000Z")
  assert.equal(parseRecrawlBefore("2026-12-05T20:22:45+08:00"), "2026-12-05T12:22:45.000Z")
  assert.equal(parseRecrawlBefore("2026-12-05"), "2026-12-05T00:00:00.000Z")
  assert.throws(() => parseRecrawlBefore("not-a-date"), /recrawlBefore/)
  assert.throws(() => parseRecrawlBefore("1234567890"), /recrawlBefore/)
})

test("isIndexedSatisfied 与 applyInspect：带 recrawlBefore 时仅 lastCrawlTime >= 阈值才出队", () => {
  const st = emptyState()
  const cutoff = "2026-12-05T12:22:45Z"
  addEntries(st, [{ url: u(1), recrawlBefore: cutoff }, { url: u(2), recrawlBefore: cutoff }, { url: u(3), recrawlBefore: cutoff }, { url: u(4) }], { property: P, now: T0 })

  // PASS 但 lastCrawlTime 早于 cutoff：保留 pending 并记录 lastCrawlTime
  assert.equal(applyInspect(st, u(1), { ok: true, indexed: true, verdict: "PASS", lastCrawlTime: "2026-12-03T20:15:09Z" }, T0), false)
  assert.equal(st.entries[u(1)].status, "pending")
  assert.equal(st.entries[u(1)].lastInspect.lastCrawlTime, "2026-12-03T20:15:09Z")

  // PASS 但 lastCrawlTime 缺失：不能证明已重抓，保留 pending
  assert.equal(applyInspect(st, u(2), { ok: true, indexed: true, verdict: "PASS", lastCrawlTime: null }, T0), false)
  assert.equal(st.entries[u(2)].status, "pending")

  // PASS 且 lastCrawlTime >= cutoff：正常出队为 indexed
  assert.equal(applyInspect(st, u(3), { ok: true, indexed: true, verdict: "PASS", lastCrawlTime: "2026-12-05T19:01:38Z" }, T0), true)
  assert.equal(st.entries[u(3)].status, "indexed")

  // 边界：exact equality 视为已满足
  assert.equal(isIndexedSatisfied({ recrawlBefore: "2026-12-05T12:22:45.000Z" }, { indexed: true, lastCrawlTime: "2026-12-05T12:22:45Z" }), true)

  // 无 recrawlBefore 的常规条目：PASS 直接出队（原有语义不变）
  assert.equal(applyInspect(st, u(4), { ok: true, indexed: true, verdict: "PASS", lastCrawlTime: "2026-12-01T00:00:00Z" }, T0), true)
  assert.equal(st.entries[u(4)].status, "indexed")
})

test("addEntries：合并 recrawlBefore 取较晚值；对已 indexed 条目按 lastCrawlTime 决定跳过或重排", () => {
  const st = emptyState()
  // 合并取较晚时间，并清掉旧 lastInspect 以便重新预查
  addEntries(st, [{ url: u(1), recrawlBefore: "2026-12-05T12:00:00Z" }], { property: P, now: T0 })
  st.entries[u(1)].lastInspect = { at: new Date(T0).toISOString(), verdict: "PASS", lastCrawlTime: "2026-12-04T00:00:00Z" }
  let r = addEntries(st, [{ url: u(1), recrawlBefore: "2026-12-06T00:00:00Z" }], { property: P, now: T0 + 1000 })
  assert.equal(r[0].action, "merged")
  assert.equal(st.entries[u(1)].recrawlBefore, "2026-12-06T00:00:00.000Z")
  assert.equal(st.entries[u(1)].lastInspect, null)
  // 较早时间不会回退覆盖较晚时间
  addEntries(st, [{ url: u(1), recrawlBefore: "2026-12-05T00:00:00Z" }], { property: P, now: T0 + 2000 })
  assert.equal(st.entries[u(1)].recrawlBefore, "2026-12-06T00:00:00.000Z")

  // 已 indexed 且 24h 内：lastCrawlTime < 新 recrawlBefore → 绕过 indexed-recently 重新入队
  addEntries(st, [{ url: u(2) }], { property: P, now: T0 })
  applyInspect(st, u(2), { ok: true, indexed: true, verdict: "PASS", lastCrawlTime: "2026-12-03T00:00:00Z" }, T0 + 1000)
  assert.equal(st.entries[u(2)].status, "indexed")
  r = addEntries(st, [{ url: u(2), recrawlBefore: "2026-12-05T12:22:45Z" }], { property: P, now: T0 + H })
  assert.equal(r[0].action, "requeued")
  assert.equal(st.entries[u(2)].status, "pending")
  assert.equal(st.entries[u(2)].recrawlBefore, "2026-12-05T12:22:45.000Z")

  // 已 indexed 且 24h 内，且 lastCrawlTime >= recrawlBefore → 仍按 indexed-recently 跳过
  addEntries(st, [{ url: u(3) }], { property: P, now: T0 })
  applyInspect(st, u(3), { ok: true, indexed: true, verdict: "PASS", lastCrawlTime: "2026-12-06T00:00:00Z" }, T0 + 1000)
  r = addEntries(st, [{ url: u(3), recrawlBefore: "2026-12-05T12:22:45Z" }], { property: P, now: T0 + H })
  assert.equal(r[0].action, "skipped")
  assert.equal(r[0].reason, "indexed-recently")

  // 非法 recrawlBefore 单条报错不影响队列
  r = addEntries(st, [{ url: u(4), recrawlBefore: "bad-time" }], { property: P, now: T0 })
  assert.equal(r[0].action, "error")
  assert.match(r[0].reason, /recrawlBefore/)
})

test("drain 与 prunePass：陈旧 PASS 页在窗口满时不误出队，有额度时与普通页分块并仅对重抓块传 --request-indexed", async () => {
  const dir = fresh()
  const cutoff = "2026-12-05T12:22:45Z"
  await seed(dir, [
    { url: u(1), priority: "high", recrawlBefore: cutoff },   // PASS 且抓取陈旧 → 需提交重抓
    { url: u(2), priority: "high", recrawlBefore: cutoff },   // PASS 且已重抓 → 出队不占额度
    { url: u(3), priority: "normal" },                        // 普通未收录页 → 需提交（不带 --request-indexed）
  ])

  // 1) 窗口满时 prunePass：u(2) 出队，u(1) 与 u(3) 留 pending
  await withState(dir, (st) => {
    for (let i = 0; i < 6; i++) st.ledger.push({ at: new Date(T0 - (4 + i) * H).toISOString(), url: u(100 + i), property: P, source: "old" })
  })
  const inspectMock = async (e) => {
    if (e.url === u(1)) return { ok: true, indexed: true, verdict: "PASS", lastCrawlTime: "2026-12-03T20:15:09Z" }
    if (e.url === u(2)) return { ok: true, indexed: true, verdict: "PASS", lastCrawlTime: "2026-12-05T19:01:38Z" }
    return { ok: true, indexed: false, verdict: "NEUTRAL", lastCrawlTime: null }
  }
  let driverRuns = 0
  const pruned = await drain({ dir, now: () => T0, env: {}, inspect: inspectMock, runDriver: async () => { driverRuns++; return { results: {} } } })
  assert.equal(driverRuns, 0)
  assert.deepEqual(pruned.indexed, [u(2)])
  assert.equal(loadState(dir).entries[u(1)].status, "pending")
  assert.equal(loadState(dir).entries[u(2)].status, "indexed")
  assert.equal(loadState(dir).entries[u(3)].status, "pending")

  // 2) 窗口释放后通过真实 createDefaultDriver + 记录 argv 的 fake worker 验证分块与 --request-indexed
  const argvLog = join(root, "recrawl-worker-argv.jsonl")
  const recWorker = join(root, "recrawl-worker.mjs")
  writeFileSync(recWorker, `
import { readFileSync, writeFileSync, appendFileSync } from "node:fs"
import { verifyWorkerToken } from ${JSON.stringify(LIB_URL)}
const a = process.argv.slice(2)
const get = (k) => a[a.indexOf(k) + 1]
if (!verifyWorkerToken(process.env)) process.exit(9)
const urls = readFileSync(get("--urls"), "utf8").split("\\n").filter(Boolean)
appendFileSync(process.env.ARGV_LOG, JSON.stringify({ urls, requestIndexed: a.includes("--request-indexed") }) + "\\n")
const st = { property: get("--property"), urls: Object.fromEntries(urls.map(u => [u, { status: "requested", checkedAt: new Date().toISOString() }])) }
writeFileSync(get("--state"), JSON.stringify(st))
process.exit(0)
`)
  // 清空账本模拟次日窗口打开
  await withState(dir, (st) => { st.ledger = [] })
  const env = { ...process.env, GSC_QUEUE_DIR: dir, GSC_QUEUE_TMP: join(root, "tmp-recrawl"), GSC_QUEUE_DRIVER_SCRIPT: recWorker, ARGV_LOG: argvLog, GSC_QUEUE_NO_INSPECT: "1" }
  const r = spawnSync(process.execPath, [join(SCRIPTS, "gsc-queue.mjs"), "drain"], { env, encoding: "utf8" })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const calls = readFileSync(argvLog, "utf8").trim().split("\n").map((l) => JSON.parse(l))
  assert.deepEqual(calls, [
    { urls: [u(1)], requestIndexed: true },
    { urls: [u(3)], requestIndexed: false },
  ])
  const stAfter = loadState(dir)
  assert.equal(stAfter.entries[u(1)].status, "requested")
  assert.equal(stAfter.entries[u(3)].status, "requested")
})

test("CLI：add --recrawl-before 与 status --json / renderStatus 正确回读", async () => {
  const dir = fresh()
  await withEnvDir(dir, async () => {
    const out = []
    const log = (s) => out.push(s)
    assert.equal(await queueMain([
      "add", "--no-drain", "--property", P, "--source", "redesign", "--priority", "high",
      "--recrawl-before", "2026-12-05T12:22:45Z", "--note", "v9改版", u(1),
    ], { log }), 0)
    assert.match(out.join("\n"), /新增 1/)
    out.length = 0
    assert.equal(await queueMain(["status", "--json"], { log }), 0)
    const j = JSON.parse(out.join("\n"))
    assert.equal(j.pending[0].recrawlBefore, "2026-12-05T12:22:45.000Z")
    assert.equal(loadState(dir).entries[u(1)].note, "v9改版")
    out.length = 0
    assert.equal(await queueMain(["status"], { log }), 0)
    assert.match(out.join("\n"), /重抓<2026-12-05T12:22:45\.000Z/)
  })
})
