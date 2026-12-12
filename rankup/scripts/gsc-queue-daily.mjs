#!/usr/bin/env node
/**
 * macOS 用户级 GSC 队列。需要已连接 Chrome 的 OpenCLI。
 * --plist [优先域名...] 只生成配置，--install [优先域名...] 安装，每刻钟按可用额度消费。
 * --run 由 launchd 调用，--dry-run 仅读计划。2026-12-12 验证配置与隔离消费。
 */
import { execFileSync } from "node:child_process"
import { realpathSync, writeFileSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { drainReal, queueDir, queueSnapshot } from "./lib-gsc-queue.mjs"

const script = fileURLToPath(import.meta.url)
const label = "dev.rankup.gsc-queue-daily"

export function launchAgent(sites, home = homedir()) {
  if (sites.some(s => !/^[a-z0-9.-]+$/i.test(s))) throw new Error("优先站点只接受域名")
  const log = join(home, "Library/Logs", label + ".log")
  // 不固化 Homebrew Cellar 的版本目录，也不把交互式 shell 的所有环境变量带入任务。
  const path = [join(home, ".local/bin"), join(home, "Library/pnpm/bin"),
    "/opt/homebrew/bin", "/usr/local/bin", dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
  return {
    Label: label,
    ProgramArguments: ["/usr/bin/env", "node", script, "--run"],
    WorkingDirectory: home,
    EnvironmentVariables: { PATH: path.join(":"), GSC_QUEUE_PRIORITY_SITES: sites.join(",") },
    StartCalendarInterval: [0, 15, 30, 45].map(Minute => ({ Minute })),
    StandardOutPath: log, StandardErrorPath: log,
  }
}

export async function runDaily({ env = process.env, dryRun = false, drainFn = drainReal, log = console.log } = {}) {
  const dir = queueDir(env)
  const before = queueSnapshot(dir, Date.now(), env)
  const report = msg => log(`${new Date().toISOString()} ${msg}`)
  if (!before.stats.canSubmit || before.consumer.busy || !before.pending.length) {
    const reason = before.consumer.busy ? "消费者忙" : !before.pending.length ? "无待办"
      : `暂停至 ${new Date(before.stats.openAt).toISOString()}`
    report(`${reason}，剩余名额 ${before.stats.remaining}`)
    return 0
  }

  // 只记录汇总。页面文本、URL、登录信息和子进程原始输出不进入无人值守日志。
  if (!dryRun) report(`开始检查，待办 ${before.pending.length}，剩余名额 ${before.stats.remaining}`)
  const result = await drainFn({ dir, env: { ...env, GSC_QUEUE_SCHEDULED: "1" }, dryRun, log: () => {} })
  if (dryRun) {
    report("演练站点 " + result.plan.map(u => new URL(u).hostname).join("、"))
    return 0
  }
  const after = queueSnapshot(dir, Date.now(), env)
  const reason = result.stopReason === "session-unavailable" ? "GSC 登录或浏览器未恢复，下次重试" : result.stopReason
  for (const [code, message] of [["property-mismatch", "资源不匹配，已跳过该站"], ["url-mismatch", "检查结果网址不匹配，已保留待办"]]) {
    if (result.failed.some(f => f.error === code)) report(message)
  }
  report(`${reason}，提交 ${result.requested.length}，已收录 ${result.indexed.length}，失败 ${result.failed.length}，待办 ${before.pending.length} → ${after.pending.length}，剩余名额 ${after.stats.remaining}`)
  return result.failed.length || ["session-unavailable", "driver-crash", "driver-no-result", "guard"].includes(result.stopReason) ? 1 : 0
}

async function main([action, ...sites]) {
  if (action === "--plist" || action === "--install") {
    const config = launchAgent(sites)
    const xml = execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "--", "-"], {
      input: JSON.stringify(config), stdio: ["pipe", "pipe", "pipe"],
    })
    if (action === "--plist") { process.stdout.write(xml); return 0 }
    const plist = join(homedir(), "Library/LaunchAgents", label + ".plist")
    writeFileSync(plist, xml, { mode: 0o600, flag: "wx" })
    try {
      execFileSync("/bin/launchctl", ["bootstrap", `gui/${process.getuid()}`, plist], { stdio: "pipe" })
    } catch (error) {
      unlinkSync(plist) // 本次独占创建的文件，注册失败不能留待下次登录时意外启动。
      throw error
    }
    return 0
  }
  if (sites.length || !["--run", "--dry-run"].includes(action)) {
    console.error("用法：gsc-queue-daily.mjs --plist|--install [优先域名...] 或 --run|--dry-run")
    return 1
  }
  return runDaily({ dryRun: action === "--dry-run" })
}

if (process.argv[1] && realpathSync(process.argv[1]) === script) {
  try { process.exitCode = await main(process.argv.slice(2)) }
  catch (error) {
    console.error(`${new Date().toISOString()} GSC 队列操作失败（${error.code ?? "检查任务配置及队列文件"}），未重置队列`)
    process.exitCode = 1
  }
}
