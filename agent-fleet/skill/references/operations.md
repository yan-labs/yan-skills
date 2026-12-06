# 操作细则：启动、发布、清理与边界

## 启动与接续

从会话启动 `fleet`/`fleet-go` 时，一条后台工具调用只放一条命令（`run_in_background: true`，命令自身前台跑，不接 `| tail`/`| head`/`grep` 等缓冲管道）。

- 监督进程脱离派发者，launcher 等到终态才退出；立即返回用 `--no-wait`，旧前台用 `--attach`。`--name`/`--report` 未传时从 brief 抬头提取。
- 新会话接手：`fleet status --running --json`，逐单发 `fleet wait <id>`（`run_in_background: true`）；`wait`/`tail` 接受短名、唯一前缀或 `latest`。
- 杀掉 fleet 外壳不等于杀掉 codex：重派进同 worktree 前先 `pgrep -fl 'codex exec.*<worktree>'`，确认底层进程已退出再重派。

## 发布与回滚

- 改 `agent-fleet` 在独立 worktree 进行，合入 `origin/main` 后两台机器各跑 `fleet-deploy <SHA>`（MacBook 可 `fleet-deploy --host mini <SHA>`；脚本本身有改动时从目标 SHA 源码直接调用）。
- `.env` 以 `0600` 存在 `~/.agent-fleet/.env`，每次发布复制过去。发布只在新建 `.stage-*` 里 `pnpm install --frozen-lockfile --ignore-workspace`，四项冒烟通过才切 `current`（保留 5 版，在用旧版延后清理）；绝不在发布目录原地装依赖或软链 `node_modules`。
- 首次发布后将 PATH 里的 `fleet`/`fleet-go`/`fleet-deploy` 和两处 Skill 原子软链到 `~/.agent-fleet/runtime/current/agent-fleet/...`。回滚用 `fleet-deploy --rollback` 或指定 SHA，用 `readlink ~/.agent-fleet/runtime/current` 和 `fleet status --json` 回读。

## 清理

用户说「清理一下」默认 7 天，直接跑 `fleet-go clean --older-than 7d`（预览加 `--dry-run --json`），删除不进回收站：
- **清理对象**：本机和远端执行机运行/报告根目录里超期的旧日志、报告、截图、巡检产物、腾空子目录，以及已合并且干净的 fleet worktree（根目录保留，软链跳过）。
- **保留对象**：运行/排队中任务、账本、调遣令、配置与状态文件（YAML/TOML、config/settings/state/checkpoint/cursor JSON）、`.env*`、`.keep-data`、`patrol-brief.md`。
- **证据与备份**（含 `backup`/`evidence`/`snapshot`/`dump`、SQL/bak/数据库副本等）：只列约 50 行以内待确认清单，主线程逐项核实并获同意后再加 `--include-backups <路径…>` 删除（远端写成 `mini:/绝对路径`）。

## 底层命令速查

新派单用 `fleet-go new --to …`；排障或脚本才直接调底层命令（`brief` 可为文件或文本，默认不限轮数）：

| 命令 | 用途 |
|---|---|
| `fleet code brief.md [--sol\|--terra\|--astra] [--review] [--fast\|--no-fast] [--low\|--high\|--xhigh]` | Codex（默认 Terra `xhigh`，详见 [Codex](codex-coding.md)） |
| `fleet openai` / `fleet haiku\|sonnet\|opus` / `fleet gpt` | OpenAI API / Claude 官方端点 / 托管 GPT |
| `fleet copy` / `fleet bulk` | `agy` 订阅 CLI 文案与批量（默认 `xhigh`） |
| `fleet grok` / `fleet grok-cli` / `fleet judge` / `fleet media` | Grok 调研与编码 / JEV 判断 / 托管多模态 |
| `fleet run` / `fleet run-many` / `fleet web start\|say\|close\|list` | 指定模型 / 批量 / 网页版 ChatGPT |
| `fleet status\|tail\|wait\|say\|stop\|resume\|list-models` | 查看、插话、停单、续跑与模型列表 |

`models.config.json` 可选 `maxOutputTokens` 会传为 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`；模型名用 `fleet list-models` 核实，读配置走 `safe-grep` 或 `redact`。

## 网页版 ChatGPT 通道

适合少量串行公开资料调研（每轮 30–110 秒，走订阅零 API 费；窗口池容量 10）：`fleet web start "..." --name <名>` → `say`（间隔 ≥8 秒）→ `close`（一次性加 `--close`，常驻加 `--keep-alive`）。发送前核实关闭记忆并切到「不个性化」，确认不了或遇验证码/限流就存 `pageText`/`pageUrl`、关会话报缺口。答案只当线索，发给 OpenAI 的内容限公开资料。

## 安全边界

- 执行者无工具沙箱（网关 `bypassPermissions`、`fleet code` 用 `danger-full-access`、Grok `--always-approve`），只读复核靠 brief 约定。只对可信目录派单，共享工作树不碰他人改动。
- 密钥绝不进对话、日志、报告或提交：读配置用 `safe-grep` 或 `2>&1 | redact`。
