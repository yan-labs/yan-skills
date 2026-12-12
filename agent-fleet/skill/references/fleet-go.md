# fleet-go 派单参考

**派单工具不设拦截，问题在执行中就地修。** 完整分工与顺位唯一真源见 `~/.agent-fleet/README.md`。

## 执行者与档位

`new` 省略 `--to` 时按[执行者与选人](executors.md)和调遣令自动选人（默认 `agy` 优先，没额度自动落到 `apily-neon --xhigh`，不再自动选 Codex/GPT），覆盖普通不点名任务、前端单 `--stage brief`、独立复核 `--for <原单名>`（一律新会话，不用贵模型，`--risk high|normal` 调档）、快照巡检 `--scene snapshot-patrol`。显式指定可用 `--to gemini|gpt|openai|claude|grok|jev`。执行单可用 `--brief-from <前端单名>` 关联出处。

Gemini `agy` 默认并发 20（`FLEET_AGY_MAX_PARALLEL`，满席位排队并在 `fleet status` 显示 `queued`）、默认 `xhigh`、无墙钟硬超时（默认 20 分钟无输出空闲超时，`FLEET_AGY_IDLE_TIMEOUT_S`）；需要 Claude 模型时走 `agy` 的 Claude：`--to gemini --model agy-sonnet` / `--model agy-opus`（或省略 `--to`，亦支持原生名 `claude-sonnet-5-5-{low,medium,high}`、`claude-opus-5-5-{low,medium,high}`）；批量 `--bulk`，文案 `--type copy`；`agy` 停用时自动改走 `apily-neon --xhigh`（独立通道 `apily`）。GPT/Gemini 均可用 `--low`/`--high`/`--xhigh` 覆写思考档。显式 `--to gpt` 默认最新 Astra（`high`），可用 `--terra`（`xhigh`）或 `--sol`（`high`）切换，fast 默认关（`--fast`/`--no-fast`）。Claude API 用 `--tier haiku|sonnet|opus|fable`；总管加 `--type orchestrate` 才可用 `--subagents`；`--make image` 用 GPT/Grok，`--make video` 用 Grok。纯机械小单用 `--no-ambition` 关默认许愿块。

## 授权与动作

| 授权块 | 对应动作 |
|---|---|
| `local`（默认） | 本地修改、构建、预览及正文授权远端修改（不含 git 提交） |
| `local-commit` | 本地修改 + 授权分支本地提交 |
| `deploy-test` | 部署候选版本到 `--deploy-target <登记 id>`（必填，须匹配本项目 `.agent-fleet/project.json` 中 `tier: "test"` 的登记，一单一个）；含本地编辑、提交与推功能分支。登记了 `mergeBranch`（仅内置测试分支 `test`/`test-oversea`/`ai-dev`/`ai-dev-oversea`）的目标只放行经 `fleet-go merge-test-pr <本单名> <PR号> --head <SHA>` 合入该分支再走流水线 |
| `deploy-prod` | 正文指定的发布全流程（自动含本地编辑、提交、推送与 TEST 发布，无需叠写冲突块） |
| `readonly-web` / `paid` / `review` | 只读联网 / 已授权付费验证 / 只读复核（可联网跑测试，仅临时目录与本单报告可写） |

`--auth` 只决定写入授权块的内容，执行者照授权块办事，不做派单拦截；动作在正文写 `动作: 改代码 / 本地提交` 或传 `--action`；用户给预算才传 `--budget`。

## 入口、上下文与预览

`## 入口` 下写 `仓库:` 与 `可写路径:`（支持 `/` 或 `~/`，只读单省后者）；`--body -` 读 stdin，`--skill <名>` 注入 Skill 指针。`fleet-go context` 看调遣令、索引、项目总则和场景；`fleet-go doctor` 查记忆 lint、调遣令、凭据忽略与 Skill 链接。

方向线归属：`fleet-go new <名> --line <线名>`（显式参数优先于 `FLEET_LINE`）；写入 run `watchLine` 并透传 Mini，缺省只提示，重派沿用已记录线名。

`fleet-go new` 向上找到最近含 `.agent-fleet/` 或 `.rankup/` 的项目根（遇 `$HOME` 停），只把路径写进 `## 开工前先看`（仓库文档、项目 README/handbook、`.rankup` 索引、全局/项目 `context-map.json`、`--skill`）。场景按「源码样板 → 全局 → `.rankup/dispatch-scenes/` → 项目 `.agent-fleet/scenes/`」覆盖，可用 `--scene a,b` 或 `--scene none`。

`--dry-run` 预览 brief（stderr 输出样板占比、将执行命令与提示）；`--no-launch` 只落盘；`fleet-go lint` 补全归类/REPORT 并自动脱敏密钥字面量；`fleet-go batch` 输出路径重叠矩阵。下面示例供测试读取：

```sh
fleet-go new inspect-docs --auth review --goal "核对文档入口" --action 只读 --body - --dry-run <<'BRIEF'
## 入口
仓库: /tmp
## 做到什么算完成
1. 核对 README 的文档入口并给出结论
BRIEF
```

## 无拦截原则与脱敏

**派单工具不设拦截，问题在执行中就地修。**
- **调遣令**：`停用`/`省着用` 只用于自动选人跳过与打一行提示；显式点名谁就派谁。`apily` 通道与 `gemini`/`gemini-sub` 独立。`--override-order`、`--no-lint`、`--force` 仅保留为无操作兼容参数。
- **无 brief 预检拦截**：缺分支/仓库/可写路径、动作与授权组合、续做节、叫停语等一律不拦；检测到疑似密钥字面量会在派发前自动替换为 `[REDACTED]` 并打一行提示。仅真正跑不起来的 CLI 参数错误（如未知授权块、无效任务名、`--body` 传非文件、同名 brief/报告已占用）会报错退出并给出修正命令。

## 工作树、重派与续做

- **写重叠三解法**：缩到互斥子目录、同仓各建 `--worktree`、或 `--after` 串行。工作树统一建在 `~/.agent-fleet/worktrees/<仓库>/<任务名>`（`FLEET_WORKTREE_ROOT` 可覆写）。合回推送且干净后用 `fleet-go worktree prune <名>` 回收；批量清理须显式 `prune --all`（默认 dry-run，`--apply` 才删）；清理存量用 `worktree migrate`；已清工作树续做用 `worktree recreate`。
- **续跑**用 `fleet-go relaunch <名>`，默认按任务 ID 找到上一棒，用原执行者和会话接着做，沿用报告和有效档位。未启动过的 brief 走首次派发。原会话无法恢复时会报错，保留拼装正文用 `--keep-brief`。显式新开用 `--new-session`，指定执行者或模型（如 `--to gpt`、`--model apily-neon`）也会新开。中断后的自动恢复和同名交接见[启动与接续](operations.md#启动与接续)。
- **修订**用 `fleet-go amend <名> "<完整最新口径>"` 整节覆盖「当前有效口径」并自动归档旧节（含手写 `主线裁定`/`当前有效口径`）到 `.brief.history.md`；加 `--say` 对在途单插话、对终态单按新口径续派；`--restart` 证实旧 run 退出后再启。已出最终报告的单返修建议用 `fleet-go new <新名> --rework-of <原单名> --goal "<返修要求>"` 开新单（在已结案原单上修订会打一行提示）。
- **Codex 自动续做**：仅新提交、改文件、产物或等待状态变化算实质进展（改报告不算）；连两轮无进展停续做标 `needs-review`（有效 `park` 豁免）；长任务已有工具调用、仅回复文字时同线程提醒续做一次，明确拒绝、权限缺口与重复停手仍停止；`FLEET_NO_CONTINUE=1` 可关。

## 执行位置、读回与子代理复核登记

默认远端 `--on mini`（Mini 不可达时自动跑一次 `mm --refresh` 重检），已在 Mini 本机自动用 `--on local`；配置走 `FLEET_MINI_*` 或 `~/.agent-fleet/mini.json`。本机启动通过 `os.execvpe` 原地替换为 `bin/fleet`，支持 `--no-wait`（或 `FLEET_DEFAULT_NO_WAIT=1`）；MacBook 侧 SSH ControlMaster 复用与合并轮询 `wait_poll()` 见[运行态轮询与连接复用](operations.md#运行态轮询与连接复用)。`fleet land` 从项目运行时适配器读 `requireMainClone`/`requirePush`/`pipelineMode`。`fleet-go status` 默认看非终态+近 1 小时（`--all` 看全部并透明回查[归档目录](operations.md#归档与防再堆积)）；`fleet-go read <名>` 读报告/结果/日志；并发池看 `FLEET_CODE_CAPACITY`/`FLEET_LIGHT_CAPACITY`/`FLEET_SLOT_CAPACITY`。

主会话子代理完成只读复核并落盘报告（含 `## 结论` 与 `Gate-Review:` 签字行）后，用下令登记进 `~/.agent-fleet/runs/` 供合并门禁核验（勿设测试用 `AGENT_FLEET_RUNS_DIR`）：

```sh
fleet-go review record --repo <owner/repo> --pr <号> --head <40位SHA> --report ~/.agent-fleet/reports/YYYY-MM-DD/<名>.md --reviewer sonnet-subagent --for <maker 任务名或 runId> [--json]
```

校验项：非 fleet 任务环境调用、`--reviewer` 匹配 `^(opus|sonnet|fable|haiku)-subagent$`、`--for` 与 `--no-maker <理由>` 二选一（`--for` 校验异执行者）、报告在 `~/.agent-fleet/reports/` 下无越界软链、含 `## 结论` 与唯一匹配的 `Gate-Review`/`Website-Gate-Review` 行、且 `gh pr view` 的 PR 头等于 `--head`；计算报告 SHA-256 写入 `reportSha256`。

maker 是 Claude 子代理（Agent 工具起的单，没有 fleet run 或 brief）时 `--for` 查不到记录，改成 `--for <任务名> --maker-executor <opus|sonnet|fable|haiku>-subagent`：按声明的执行者登记，同样拒绝与复核者同家族，并拒绝把 maker 自己的报告（`<任务名>.md`）当复核报告；已有 fleet 记录时以记录为准，声明与记录冲突直接拒绝。记录里 `makerSource` 为 `declared-subagent`，`forRunId` 为空。`--no-maker <理由>` 只留给确实没有可指认 maker 的情形。`--for` 命中 fleet maker 且它有未答的 `review` 信号时，登记后会自动答复并唤醒（回执见 `autoReply`），不必再手动 `fleet say --ask`。
