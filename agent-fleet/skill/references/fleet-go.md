# fleet-go 派单参考

## 执行者与档位

`new` 用 `--to gpt|openai|claude|grok|gemini|jev` 指定执行者。三类角色可省略 `--to`，由 `fleet-go` 按[执行者与选人](executors.md)和调遣令自动选：前端单 `--stage brief`（Neon，不派 GPT）、独立复核 `--for <原单名>`（一律新会话，Neon → 中档 GPT，不用 Fable/Astra/Opus，`--risk high|normal` 调档）、快照巡检 `--scene snapshot-patrol`（Neon → agy → Sonnet，不派 GPT）。执行单可用 `--brief-from <前端单名>` 关联出处。

GPT 默认 Terra（`xhigh`），`--sol`（`high`）与 `--astra`（`medium`）互斥，fast 默认关（`--fast`/`--no-fast`）。GPT/Gemini 均可用 `--low`/`--high`/`--xhigh` 覆写思考档（`agy` 默认 `xhigh`，Neon 默认 `high`）。Claude 用 `--tier haiku|sonnet|opus|fable`；总管加 `--type orchestrate` 才可用 `--subagents`；Gemini 批量 `--bulk`，文案 `--type copy`，`agy` 停用时 `--to gemini` 自动走 `kollab-gateway-neon`。`--make image` 用 GPT/Grok，`--make video` 用 Grok。纯机械小单用 `--no-ambition` 关默认许愿块。

## 授权与动作

| 授权块 | 对应动作 |
|---|---|
| `local`（默认） | 本地修改、构建、预览及正文授权远端修改（不含 git 提交） |
| `local-commit` | 本地修改 + 授权分支本地提交 |
| `deploy-test` | 部署候选版本到 `--deploy-target <登记 id>`（必填，须匹配本项目 `.agent-fleet/project.json` 中 `tier: "test"` 的登记，一单一个）；含本地编辑、提交与推功能分支。登记了 `mergeBranch`（仅内置测试分支 `test`/`test-oversea`/`ai-dev`/`ai-dev-oversea`）的目标只放行经 `fleet-go merge-test-pr <本单名> <PR号> --head <SHA>` 合入该分支再走流水线 |
| `deploy-prod` | 正文指定的发布全流程（自动含本地编辑、提交、推送与 TEST 发布，无需叠写冲突块） |
| `readonly-web` / `paid` / `review` | 只读联网 / 已授权付费验证 / 只读复核（可联网跑测试，仅临时目录与本单报告可写） |

动作在正文写 `动作: 改代码 / 本地提交` 或传 `--action`；`发布`/`上线` 并入部署授权检查（`deploy_gate`），否定或只读前缀不误伤；用户给预算才传 `--budget`。

## 入口、上下文与预览

`## 入口` 下写 `仓库:` 与 `可写路径:`（支持 `/` 或 `~/`，只读单省后者）；`--body -` 读 stdin，`--skill <名>` 注入 Skill 指针。`fleet-go context` 看调遣令、索引、项目总则和场景；`fleet-go doctor` 查记忆 lint、调遣令、凭据忽略与 Skill 链接。

`fleet-go new` 向上找到最近含 `.agent-fleet/` 或 `.rankup/` 的项目根（遇 `$HOME` 停），只把路径写进 `## 开工前先看`（仓库文档、项目 README/handbook、`.rankup` 索引、全局/项目 `context-map.json`、`--skill`）。场景按「源码样板 → 全局 → `.rankup/dispatch-scenes/` → 项目 `.agent-fleet/scenes/`」覆盖，可用 `--scene a,b` 或 `--scene none`；项目 `.agent-fleet/project.json` 的 `briefGates` 可声明必填节。

`--dry-run` 预览 brief（stderr 输出样板占比、将执行命令与提示）；`--no-launch` 只落盘；`fleet-go lint` 单查 brief；`fleet-go batch` 输出路径重叠矩阵。下面示例供测试读取：

```sh
fleet-go new inspect-docs --to gpt --auth review --goal "核对文档入口" --action 只读 --body - --dry-run <<'BRIEF'
## 入口
仓库: /tmp
## 做到什么算完成
1. 核对 README 的文档入口并给出结论
BRIEF
```

## 派单检查

红线硬拦：密钥字面量、动作授权不匹配（含 `deploy_gate`）、运行中同名/报告冲突、显式写的 `仓库:` 非绝对路径或执行机不存在、正文堆叠多个续做/裁定节、无效参数或调遣令停用（`input` 错会附可直接复制的修正命令）。其余（缺分支、缺仓库/可写路径、自然语言动作、许愿基线、写范围重叠、仅 4 类高危指令词）默认只提示或放行，不刷敏感词行级警告；确需带结构缺口派发用 `FLEET_BRIEF_GATE=warn`。

## 工作树、重派与续做

- **写重叠三解法**：缩到互斥子目录、同仓各建 `--worktree`、或 `--after` 串行。工作树统一建在 `~/.agent-fleet/worktrees/<仓库>/<任务名>`（`FLEET_WORKTREE_ROOT` 可覆写）。合回推送且干净后用 `fleet-go worktree prune <名>` 回收；批量清理须显式 `prune --all`（默认 dry-run，`--apply` 才删）；清理存量用 `worktree migrate`；已清工作树续做用 `worktree recreate`。
- **重派与修订**：`fleet-go relaunch` 沿用原 brief、报告和有效档位（保留拼装正文用 `--keep-brief`）。`fleet-go amend <名> "<完整最新口径>"` 整节覆盖「当前有效口径」并自动归档旧节（含手写 `主线裁定`/`当前有效口径`）到 `.brief.history.md`；加 `--say` 对在途单插话、对终态单按新口径续派；`--restart` 证实旧 run 退出后再启。已出最终报告的单必须用 `fleet-go new <新名> --rework-of <原单名> --goal "<返修要求>"` 开新单。调遣令停用需经授权加 `--override-order`。
- **Codex 自动续做**：仅新提交、改文件、产物或等待状态变化算实质进展（改报告不算）；连两轮无进展停续做标 `needs-review`（有效 `park` 豁免），`FLEET_NO_CONTINUE=1` 可关。

## 执行位置、读回与子代理复核登记

默认远端 `--on mini`（Mini 不可达时自动跑一次 `mm --refresh` 重检），已在 Mini 本机自动用 `--on local`；配置走 `FLEET_MINI_*` 或 `~/.agent-fleet/mini.json`。`fleet land` 从项目运行时适配器读 `requireMainClone`/`requirePush`/`pipelineMode`。`fleet-go status` 默认看非终态+近 1 小时（`--all` 看全部）；`fleet-go read <名>` 读报告/结果/日志；并发池看 `FLEET_CODE_CAPACITY`/`FLEET_LIGHT_CAPACITY`/`FLEET_SLOT_CAPACITY`。

主会话子代理完成只读复核并落盘报告（含 `## 结论` 与 `Gate-Review:` 签字行）后，用下令登记进 `~/.agent-fleet/runs/` 供合并门禁核验（勿设测试用 `AGENT_FLEET_RUNS_DIR`）：

```sh
fleet-go review record --repo <owner/repo> --pr <号> --head <40位SHA> --report ~/.agent-fleet/reports/YYYY-MM-DD/<名>.md --reviewer opus-subagent --for <maker 任务名或 runId> [--json]
```

校验项：非 fleet 任务环境调用、`--reviewer` 匹配 `^(opus|sonnet|fable|haiku)-subagent$`、`--for` 与 `--no-maker <理由>` 二选一（`--for` 校验异执行者）、报告在 `~/.agent-fleet/reports/` 下无越界软链、含 `## 结论` 与唯一匹配的 `Gate-Review`/`Website-Gate-Review` 行、且 `gh pr view` 的 PR 头等于 `--head`；计算报告 SHA-256 写入 `reportSha256`。
