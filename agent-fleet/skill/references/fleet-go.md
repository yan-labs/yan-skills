# fleet-go 派单参考

派单工具只提示，问题在执行中处理。

## 执行者与档位

按 `~/.agent-fleet/README.md`「派单分工」选执行者。显式通道用 `--to`，命令默认行为见[执行者参数](executors.md#省略执行者参数时)。关联前端单用 `--brief-from <前端单名>`，复核用 `--auth review --action 只读`，调档用 `--risk high|normal`。

档位与开关（通道并发与细则见[执行者与选人](executors.md)）：`agy` 显式点名用 `--model agy-carbon|agy-neon|agy-sonnet|agy-opus`（或原生名）；批量 `--bulk`，文案 `--type copy`；GPT/Gemini 用 `--low`/`--high`/`--xhigh` 覆写思考档；`--to gpt` 默认最新 Astra `high`，可用 `--sol`/`--astra`，fast 默认关（`--fast`/`--no-fast`）；Claude API 用 `--tier haiku|sonnet|opus|fable`；总管加 `--type orchestrate` 才可用 `--subagents`；`--make image` 用 GPT/Grok，`--make video` 用 Grok。

## 授权与动作

| 授权块 | 对应动作 |
|---|---|
| `local`（默认） | 本地修改、构建、预览及正文授权远端修改（不含 git 提交） |
| `local-commit` | 本地修改 + 授权分支本地提交 |
| `deploy-test` | 部署候选版本到 `--deploy-target <登记 id>`（必填，须匹配本项目 `.agent-fleet/project.json` 中 `tier: "test"` 的登记，一单一个）；含本地编辑、提交与推功能分支。登记了 `mergeBranch`（仅内置测试分支 `test`/`test-oversea`/`ai-dev`/`ai-dev-oversea`）的目标只放行经 `fleet-go merge-test-pr <本单名> <PR号> --head <SHA>` 合入该分支再走流水线 |
| `deploy-prod` | 正文指定的发布全流程（含本地编辑、提交、推送与 TEST 发布）。`--deploy-target <登记 id>` 必填，生产与预发目标登记为 `tier: "prod"` |
| `readonly-web` / `paid` / `review` | 只读联网 / 已授权付费验证 / 只读复核（可联网跑测试，仅临时目录与本单报告可写） |

`--auth` 只决定写入授权块的内容，执行者照授权块办事；动作在正文写 `动作: 改代码 / 本地提交` 或传 `--action`；用户给预算才传 `--budget`。

已有任务未登记目标时，`fleet-go amend <本单名> "补齐部署目标" --deploy-target <登记 id>` 补齐后可重派。切换测试与生产授权时重新指定目标。

受管合并默认使用本单登记仓库的 GitHub origin。合并子仓 PR 时加 `--repo <owner/repo>`。子仓须在登记仓库 GitHub origin 默认分支的本地追踪提交中同时有 `.gitmodules` 登记和对应的 Git 子模块条目。更新根仓的远端追踪引用后，受管合并才会认出新登记的子仓。目标分支仍由同一个部署目标的 `mergeBranch` 决定。

## 入口、上下文与预览

`## 入口` 下写 `仓库:` 与 `可写路径:`（支持 `/` 或 `~/`，只读单省后者）；`--body -` 读 stdin，`--skill <名>` 注入 Skill 指针。`fleet-go context` 看调遣令、索引、项目总则和场景；`fleet-go doctor` 查记忆 lint、调遣令、凭据忽略与 Skill 链接。

方向线归属：`fleet-go new <名> --line <线名>`（显式参数优先于 `FLEET_LINE`）；写入 run `watchLine` 并透传 Mini，缺省只提示，重派沿用已记录线名。

`fleet-go new` 向上找到最近含 `.agent-fleet/` 或 `.rankup/` 的项目根（遇 `$HOME` 停），只把路径写进 `## 开工前先看`（仓库文档、项目 README/handbook、`.rankup` 索引、全局/项目 `context-map.json`、`--skill`）。场景按「源码样板 → 全局 → `.rankup/dispatch-scenes/` → 项目 `.agent-fleet/scenes/`」覆盖，可用 `--scene a,b` 或 `--scene none`。

`--dry-run` 预览 brief（stderr 顶部列出前置四步清单，并输出样板占比、将执行命令与提示）；缺前置四步（需求分析、拆解、抽象、许愿目标）时打一行提示并在台账记「前置流程：缺」，不拦截。`--no-launch` 只落盘；`fleet-go lint` 补全归类/REPORT 并自动脱敏密钥字面量；`fleet-go batch` 输出路径重叠矩阵。下面示例供测试读取：

```sh
fleet-go new inspect-docs --auth review --goal "核对文档入口" --action 只读 --body - --dry-run <<'BRIEF'
## 需求分析
受益人：首次接手仓库的新人；真实回报：只看 README 即可一次跑通首条命令。
## 拆解
文档入口查找 → 环境准备 → 首条命令运行。
## 抽象
根因：文档入口散落且与脚本脱节。
## 许愿目标
1. 新人首次跑通耗时降到 1/100（先实测基线，目标 ≤3 分钟）。
## 入口
仓库: /tmp
## 做到什么算完成
1. 核对 README 的文档入口并给出前后用时与结论
BRIEF
```

## 无拦截原则与脱敏

- **调遣令与兼容参数**：点名「停用」通道不拦截，按 `src/executor-caps.json` 直接改派并记台账（`--override-order` 保留原通道）；`省着用` 只打提示。`apily` 与 `gemini-sub` 独立。`--no-lint`/`--force`/`--no-ambition` 为无操作兼容参数。
- **无 brief 预检拦截**：缺分支/仓库/可写路径、动作与授权组合、续做节、叫停语等一律不拦；检测到疑似密钥字面量会在派发前自动替换为 `[REDACTED]` 并打一行提示。CLI 输入错误（如部署授权缺目标、未知授权块、`--body` 传非文件、同名 brief/报告已占用）报错退出并给出修正方式。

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
