# 操作细则：启动、发布、清理与边界

## 启动与接续

从会话启动 `fleet`/`fleet-go` 时，一条后台工具调用只放一条命令（`run_in_background: true`，命令自身前台跑，不接 `| tail`/`| head`/`grep` 等缓冲管道）。

- **独立监督（detach）**：默认由独立监督进程（`detached: true`、独立进程组）承载执行，忽略 `SIGHUP` 与未带 `.stop` 的 `SIGTERM`/`SIGINT`，仅由 `fleet stop` 停单；关闭终端、SSH 断连或杀 launcher 不影响在跑任务。启动握手默认 120s（`FLEET_DETACH_START_TIMEOUT_MS`），超时回读持久 ready 回执，不重发。
- agy、Codex 和 Claude SDK 在可安全续接的空闲超时或意外中断后，使用原会话 ID 和中断提示继续。监督进程仍在时沿用原 runId。连续中断且无进展时，执行器和监督器共用已有退避次数，耗尽后保留会话并释放槽位。总管已登记 park 或仍有在途子单时暂停空闲判定。明确停止、拒绝、额度耗尽或工具执行结果未明时不自动重试。
- 手动续跑用 `fleet resume <runId> "续做说明"`，会生成新 runId。同名新单在跑且只需旧会话整理交接时，用 `fleet resume <旧runId> --handoff`，交接内容写入独立结果，不接管子单、不改当前报告。该模式不接受额外任务或指定输出路径，同一会话不能并发运行。交接单不能再续成普通任务。
- **阻塞等待与 `--no-wait`**：本机 `fleet-go new`/`relaunch` 通过 `os.execvpe` 原地替换为 `bin/fleet`（零闲置 Python 进程），默认阻塞到终态以兼容后台完成通知；传 `--no-wait`（或设 `FLEET_DEFAULT_NO_WAIT=1`）就绪即返回 `runId` 供 `fleet wait --any` 汇总等待；旧前台用 `--attach`，`--detach` 保留为默认兼容别名。`--name`/`--report` 未传时从 brief 抬头提取。
- 新会话接手：`fleet status --running --json`，逐单发 `fleet wait <id>`（`run_in_background: true`）或合并 `fleet wait --any <id>...`；`wait`/`tail` 接受短名、唯一前缀或 `latest`。
- 杀掉 fleet 外壳不等于杀掉 codex：重派进同 worktree 前先 `pgrep -fl 'codex exec.*<worktree>'`，确认底层进程已退出再重派。

## 运行态轮询与连接复用

第一阶段运行时瘦身已移除全目录 `fs.watch` 惊群与高频短命子进程轮询：
- **单文件事件 + 降频兜底**：`watchInbox`、`parkEvents` 与 `waitDetached`/`wait --any` 均监听目标单文件（`.inbox`/`.json`/`.job.json`/`.asks`，含原子 rename 重挂与 25ms kqueue 注册窗补采）；延迟信箱先比目录 `mtimeNs/ctimeNs` 且 `unackedOnly` 跳过 `.ack`。
- **挂起态与监督器低开销**：park 期间暂停收件箱定时轮询（保留单文件 watcher），本地条件兜底 5s / 外部 30s；等待者 2s/5s 兜底且仅 `.asks` 变更或终态查 SQLite；`isRecordedProcessAlive` 先 `kill(pid, 0)` 并缓存命令行 30–60s；`agy` 席位包装阻塞 `child.wait()` + `SIGALRM`；`supervise()` 仅日志静默 ≥120s 时最多每 120s 跑单条 `git status --porcelain -b`。
- **MacBook → Mini 连接复用**：`mini.py` 与 `watch-store.py` 探测支持 `--ssh-args` 的 `mm` 后自动启用 SSH ControlMaster（`ControlMaster=auto`、`ControlPath=~/.ssh/fleet-cm-%C`、`ControlPersist=10m`，`FLEET_MINI_SSH_MUX=0` 可关），等待循环将 `query` + `progress_chunk` + `wait_events` 合并为单次 SSH `wait_poll()`。

## 归档与防再堆积

为控制热目录规模（`runs/` 目标 ≤2,000、上限 3,000；`runs/deferred-mail/` 目标 ≤400、上限 500），已结束的旧 run、job 与已回执/陈旧延迟信件**只移不删**，归档至 `~/.agent-fleet/runs-archive-YYYY-MM-DD/`，每笔搬移记录进可原子还原的 JSONL 清单（`manifest-*.jsonl` / `manifest-ack-YYYY-MM-DD.jsonl`）：
- **自动归档**：`fleet-watch --dispatch` 每 15 分钟非阻塞执行一次 `fleet-runs-archive.mjs --quiet`（由 `host-lock.py runs-archive` 互斥）；无 `askId` 延迟信件回执后当场移入当日归档目录。在途/挂起单、传递引用链、5 分钟保护窗与损坏 JSON 均受保护。
- **手动归档与还原**：手动执行 `fleet archive-runs [--dry-run] [--json]`；还原用 `fleet archive-runs --restore <manifest.jsonl> [--dry-run] [--json]`（逆序不覆盖还原，保留符号链接与 `.waiters`）。
- **透明回查**：`fleet status` 默认 24h 视图只看热目录；按 ID/短名查 `tail`/`resume`/`timeline`/`wait` 以及 `fleet-go status --all` 均自动回查 `runs-archive-*`。

## 发布

- 改 `agent-fleet` 在独立 worktree 进行，合入 `origin/main` 后两台机器各跑 `fleet-deploy <SHA>`（MacBook 可 `fleet-deploy --host mini <SHA>`；脚本本身有改动时从目标 SHA 源码直接调用）。
- `.env` 以 `0600` 存在 `~/.agent-fleet/.env`，每次发布复制过去。发布只在新建 `.stage-*` 里 `pnpm install --frozen-lockfile --ignore-workspace`，四项冒烟通过才切 `current`；绝不在发布目录原地装依赖或软链 `node_modules`。
- 首次发布后将 PATH 里的 `fleet`/`fleet-go`/`fleet-deploy` 和两处 Skill 原子软链到 `~/.agent-fleet/runtime/current/agent-fleet/...`。发布时清理未被运行进程引用的旧版本，也可运行 `fleet-deploy --prune` 清理；用 `readlink ~/.agent-fleet/runtime/current` 和 `fleet status --json` 回读。

## 修改 agent-fleet 后怎么测试

在 yan-skills 源码的 `agent-fleet/` 目录运行。小改动跑 `pnpm test:quick`，再单独验证改到的场景，两项通过即可交付。例如，查调遣令可用 `node test/assert-helper.mjs --isolated node test/order-test.mjs`，Python 用 `node test/assert-helper.mjs --isolated python3 test/routing-test.py`。

- quick 固定跑假上游冒烟、brief、队列健康、结论和测试入口自测。它从本地 `origin/main` 与 HEAD 的共同祖先算起，包含分支提交、暂存、未暂存和未跟踪的文件。没有该远端引用时只比较 HEAD 与工作区。按同名文件、引用和入口映射选测，间接依赖和新增场景仍要定向验证。
- 只有队列、路由、授权或安全改动需要全量。用 `fleet bg -- pnpm test` 在后台跑，记下 jobId，继续其他工作，无需专门 park 干等。报告写实际终态、耗时和失败文件，运行中不能记为通过。
- 全量及 quick 选中邮箱并发测试时，等其他测试完成后单独压测 30 秒。需要连续 300 秒的长测用 `pnpm test:contention`。两者都用 20 路请求，要求请求零失败且派发进程保持存活。
- 全量清单在 `test/suites.mjs`。按可用 CPU 最多开 10 路，唤醒测速和邮箱压测分别独占。detach 分成 7 个场景，shortcuts 下的 3 个独立测试分别调度，直接运行两个原文件仍执行全部场景。新增顶层测试放入对应组，跨语言或间接调用按需补 `test/run.mjs` 的选测映射。每个文件有独立的 HOME、临时目录、运行记录和账本，任一失败都会让整组失败。

## 依赖与运行时版本

- **包管理**：`agent-fleet` 依赖安装与升级一律用 `pnpm`（`pnpm run check-sdk`、`pnpm add --save-exact`、`pnpm test`）。
- **当前已验证基线（2026-12-14，Mini）**：
  - `agent-fleet` 依赖：`@anthropic-ai/claude-agent-sdk@0.3.346`（内置 Claude Code `2.1.346`），peer `@anthropic-ai/sdk@1.20.0`、`@modelcontextprotocol/sdk@1.32.2`、`zod@4.6.7`。
  - Mini 运行环境 CLI：`claude 2.1.346`（pnpm 全局）、`agy 1.5.30`（`~/.local/bin/agy` 自更新）、`codex 0.177.4`（pnpm 全局）、`grok 1.0.112`（pnpm 全局）、`gemini-api 0.7.0`（`~/.local/bin/gemini-api`）、`opencli 2.0.3-yan.1`（pnpm 全局 link 定制 fork）、`ego-browser 0.6.4.33`（`/Applications/ego lite.app` 自更新）、`node v26.15.0`（brew）、`pnpm 12.28.0`（brew）、`uv 0.13.14`（`~/.local/bin/uv` 自更新；brew `0.13.13`）、`gh 2.106.1`（brew）、`python3 3.9.6`（系统 CLT；brew `python@3.14 3.14.11` / `python@3.15 3.15.3`）。

## 清理

用户说「清理一下」默认 7 天，直接跑 `fleet-go clean --older-than 7d`（预览加 `--dry-run --json`），删除不进回收站：
- **清理对象**：本机和远端执行机运行/报告根目录里超期的旧日志、报告、截图、巡检产物、腾空子目录，以及已合并且干净的 fleet worktree（根目录保留，软链跳过）。
- **保留对象**：运行/排队中任务、账本、调遣令、配置与状态文件（YAML/TOML、config/settings/state/checkpoint/cursor JSON）、`.env*`、`.keep-data`、`patrol-brief.md`、`runs-archive-*` 归档目录。
- **证据与备份**（含 `backup`/`evidence`/`snapshot`/`dump`、SQL/bak/数据库副本等）：只列约 50 行以内待确认清单，主线程逐项核实并获同意后再加 `--include-backups <路径…>` 删除（远端写成 `mini:/绝对路径`）。

## 底层命令速查

新派单用 `fleet-go new --to …`；排障或脚本才直接调底层命令（`brief` 可为文件或文本，默认不限轮数）：

| 命令 | 用途 |
|---|---|
| `fleet code brief.md [--low\|--high\|--xhigh] [--review] [--cwd dir]` | 默认 `agy`（没额度落到 `apily-neon --xhigh`）；显式 `--terra/--sol/--astra` 走 Codex |
| `fleet openai` / `fleet haiku\|sonnet\|opus` / `fleet gpt` | OpenAI API / Claude 官方端点 / 托管 GPT |
| `fleet copy` / `fleet bulk` | `agy` 订阅 CLI 文案与批量（默认 `xhigh`） |
| `fleet grok` / `fleet grok-cli` / `fleet judge` / `fleet media` | Grok 调研与编码 / JEV 判断 / 托管多模态 |
| `fleet run` / `fleet run-many` / `fleet web start\|say\|close\|list` | 指定模型 / 批量 / 网页版 ChatGPT |
| `fleet status\|tail\|wait\|say\|stop\|resume\|archive-runs\|list-models` | 查看、插话、停单、续跑、归档/还原与模型列表 |

`models.config.json` 可选 `maxOutputTokens` 会传为 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`；模型名用 `fleet list-models` 核实，读配置走 `safe-grep` 或 `redact`；结构化失败原因口径见 [账本与失败分类](ledger.md#核心字段v2兼容-v1)。

## 网页版 ChatGPT 通道

适合少量串行公开资料调研（每轮 30–110 秒，走订阅零 API 费；窗口池容量 10）：`fleet web start "..." --name <名>` → `say`（间隔 ≥8 秒）→ `close`（一次性加 `--close`，常驻加 `--keep-alive`）。发送前核实关闭记忆并切到「不个性化」，确认不了或遇验证码/限流就存 `pageText`/`pageUrl`、关会话报缺口。答案只当线索，发给 OpenAI 的内容限公开资料。

## 凭据探测与安全边界

- **不走 macOS Keychain 回退**：`gemini-api` 通道仅认显式环境变量 `GEMINI_API_KEY`（缺 key 直接返回结构化 `auth` 失败，绝不回退探测 Keychain）；`fleet team` 与路由仅检查环境变量存在性与 CLI 登录态（`codex login status`/`grok models`），不读/不回显密钥值，也不在无头 SSH 会话触发 Keychain 弹窗。
- **宿主与配置隔离**：SDK 执行器经 `src/isolated-env.mjs` 剥离继承的 `ANTHROPIC_*`/`CLAUDE_*`/`APILY_*` 变量，并将 `CLAUDE_CONFIG_DIR` 指向 `~/.agent-fleet/claude-config`，不触碰用户 `~/.claude` 与 Keychain 登录态。
- **全权限约定**：执行者无工具沙箱（网关 `bypassPermissions`、`fleet code` 用 `danger-full-access`、Grok `--always-approve`），只读复核靠 brief 约定。只对可信目录派单，共享工作树不碰他人改动。
- 密钥绝不进对话、日志、报告或提交：读配置用 `safe-grep` 或 `2>&1 | redact`。
