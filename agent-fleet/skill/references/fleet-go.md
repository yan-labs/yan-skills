# fleet-go 派单参考

## 执行者与档位

`new` 用 `--to gpt|openai|claude|grok|gemini|jev` 指定执行者。三种角色可以省略 `--to`，由 fleet-go 按[执行者与选人](executors.md)的顺位和调遣令自动选并在 stderr 说明选了谁、跳过了谁：前端单 `--stage brief`（Neon → Fable，不可用的自动跳过，不派 GPT）、复审单 `--for <原单名>`（按 maker 与风险档选，`--risk high|normal` 可改）、快照巡检 `--scene snapshot-patrol`（Gemini agy → Sol）。执行单用 `--brief-from <前端单名>` 记下 brief 出处，复审选人时会避开它。默认 Terra 普通模式，`--sol`与 `--astra` 互斥，`--no-fast` 关闭 fast（与 `--fast` 互斥）；简单、机械或只读轻量单可选 Terra（`--terra`/`--simple`）。已停派 Luna（`--luna`），传入会提示并改用 Sol。GPT 可用 `--low`、`--high`（默认 medium）；Gemini 默认 xhigh，可用 `--low`/`--high`/`--xhigh`。Claude 用 `--tier haiku|sonnet|opus|fable`，Grok 可用 `--model`，仅获授权且显式标记 `--type orchestrate` 的总管可用 `--subagents`，Gemini 批量用 `--bulk`；文案标记 `--type copy`，非文案任务指定仓库并自动建独立 worktree，通过 `agy` 按 brief 授权执行。只读复核用 `--review`（适用于 GPT 和 Grok；Gemini 复核用 `--auth review --action 只读`），GPT 独审按执行档位选参数：Terra 做，用 `--to gpt --sol --review`；Sol 做，用 `--to gpt --astra --review`。其他复核者选法见全局 `~/.agent-fleet/README.md`「独立复核」。

每单默认附加许愿块（`templates/blocks/ambition.md`，提炼方法见[许愿提炼](wish-distillation.md)）；纯机械或单步发布单用 `--no-ambition` 关闭，GPT 单会把该参数透传给 `fleet code`。关闭只是不附加默认块，不改写正文；正文已带完整许愿块时不重复附加。

`--make image` 用 GPT 或 Grok，`--make video` 用 Grok。交付实际生成文件。授权和费用按任务范围执行。

## 授权与动作

| 授权块 | 对应动作 |
|---|---|
| `local`（默认） | 本地修改、构建、预览及正文授权的远端修改（不含 git 提交） |
| `local-commit` | 本地修改加授权分支本地提交 |
| `deploy-test` | 把候选版本部署到 `--deploy-target <登记 id>` 指定的那一个目标，经受管配置用 TEST 身份连 TEST 数据，测试账号可编辑保存；已含本地编辑、提交与推送功能分支。`--deploy-target` 必填，须与项目 `.agent-fleet/project.json` 的 `deployTargets` 里登记的 id 完全相等且档位是 `test`，一单一个；不含生产、预发、其他机器、合入环境分支、覆盖共享 TEST 上别人在跑的版本。登记项声明了 `mergeBranch`（只能是内置测试分支 `test`、`test-oversea`、`ai-dev`、`ai-dev-oversea` 之一）的目标按流程发：只放行经 PR 合入这一条分支再走团队流水线，合并只用 `fleet-go merge-test-pr <本单名> <PR 号> --head <候选提交>`（仓库固定为本单登记仓库的 origin，先核验 PR 的 base 和头） |
| `deploy-prod` | 正文指定的发布全流程（自动蕴含本地编辑、提交、分支推送与 TEST 发布，无需叠加 `local`/`local-commit`/`deploy-test`） |
| `readonly-web` | 只读联网 |
| `paid` | 已授权的付费验证 |
| `review` | 只读复核，可联网、跑测试，仅临时目录及本单报告可写 |

正文写 `动作: 改代码 / 本地提交` 或用 `--action` 生成动作行。只列实际动作；授权不匹配会被拦截。用户给预算才用 `--budget`。

## 入口与上下文指针

在 `## 入口` 下填 `仓库:` 和 `可写路径:` 的绝对路径（只读单省略后者）。`--body` 读文件或 `-` 读标准输入；`--skill <名>` 可重复传，自动把对应 Skill 路径放进 brief 的 `## 开工前先看`。

`fleet-go context` 输出调遣令、全局索引、项目总则和场景清单；`fleet-go doctor` 检查记忆 lint、调遣令、凭据忽略、本机/远端安装及四家 CLI 的 Skill 目录完整性。

从入口仓库或当前目录向上定位最近包含 `.agent-fleet/` 或 `.rankup/` 的项目根（遇 `$HOME` 立即停止，不越界读取全局 `~/.agent-fleet/`）。

- `fleet-go new` 自动收集指针写入 `## 开工前先看`（只放路径，不全文塞入）：仓库 `AGENTS.md`/`CLAUDE.md`/`README.md`、项目 `.agent-fleet/handbook.md`/`README.md`、`.rankup/INDEX.md`/`decisions.md`（存在 `.rankup/` 时自动带 `rankup` Skill）、全局 `~/.agent-fleet/context-map.json` 命中的规则、项目 `.agent-fleet/context-map.json`（或 `context.json`）以及 `--skill` 显式参数。
- 场景按源码样板、全局场景、兼容旧路径 `.rankup/dispatch-scenes/`、项目 `.agent-fleet/scenes/` 依次覆盖同名场景。
- 场景文件由两行 `---` 围住 JSON 头，后接 Markdown 正文。`new --scene` 接受逗号分隔的场景名，`--scene none` 跳过自动匹配。
- 可选的 `.agent-fleet/project.json` 用 `briefGates` 声明必填节。

## 预览与预检

`--dry-run` 把 brief 写到 stdout，把各样板字符数、它们相对于完整 brief 的占比、将执行的命令和适用的默认回滚提示写到 stderr。用 `--no-launch` 仅生成 brief。`fleet-go lint` 可单独检查 brief。`fleet-go batch` 读取每项为 `new` 参数数组的 JSON 清单，输出路径重叠矩阵。

以下代码块供仓库的示例测试读取。入口使用现存的临时目录，命令只预览。直接可运行的写法见[快速派单](../SKILL.md#快速派单)。

```sh
fleet-go new inspect-docs --to gpt --auth review --goal "核对文档入口" --action 只读 --body - --dry-run <<'BRIEF'
## 入口
仓库: /tmp
## 做到什么算完成
1. 核对 README 的文档入口并给出结论
BRIEF
```

## 派单检查

默认补齐归类、报告和样板。未填可写路径时使用明确的写路径、仓库/项目或报告目录。明确的本地提交或代码推送记入 `local-commit`，仅限指定分支推送。生产部署、线上写入、付费和删数据须在 brief 或调用参数中明确授权。检查拒绝凭据字面量和运行中任务的同名或报告冲突。已结束的同名任务使用新后缀，原产物保留。

入口字段、动作词、项目验收字段、Mini 路径、重复问题和写范围重叠默认提示，样板占比随预览显示。用 `FLEET_STRICT=1` 恢复这些检查原有的严格行为。无效的启动选项、不可用的通道、明确的调遣停用和前置依赖仍需解决；`input` 类拦截（已在 Mini 显式传 `--on mini`、`--body` 非文件、同名 brief、缺 `--local-reason`、未知授权块、指定报告已存在、未知场景等）会在报错里给出可直接复制的修正命令。槽位满时排队，额度按已有额度策略处理。

## 重叠与工作树

可写路径重叠有三种修法。缩小到真实互斥的子目录，给同仓写入者各建 `--worktree`，或者用 `--after` 明确串行。REPORT 和 checkpoint 按任务分配，勿将共享报告根当作写入范围。提示给出占用者和冲突路径。已有任务重新划分写入范围时需更新 brief 与保存的范围，或另建新任务。

工作树基于入口仓库，缺入口才由写入路径推断，统一建在 `~/.agent-fleet/worktrees/<仓库>/<任务名>`（可用 `FLEET_WORKTREE_ROOT` 覆盖），并自动登记到 brief 元数据与 run 状态记录。合回、进远端或 PR 已合/已关且工作树干净、无进程 cwd/在途任务/本机设施引用后，用 `fleet-go worktree prune <任务名>` 清理单任务工作树；批量回收须显式用 `fleet-go worktree prune --all`（默认 dry-run 只盘点，加 `--apply` 才真删），不带任务名的 `prune` 直接拒绝执行。处理历史散落存量用 `fleet-go worktree migrate [仓库...]`（默认 dry-run 只盘点，加 `--apply` 仅清理证明安全的项，最近 24h 有改动、detached HEAD、PR 状态查不到/分页截断、含未清理子模块分支/stash/忽略文件或任何风险项一律保留并说明原因）。已清理的任务需要续做时，按提示用 `fleet-go worktree recreate`，手工基线可用 `--base`。

## 重派与续做

`fleet-go relaunch` 按任务名沿用 brief、报告和档位；同名在途任务先处理，跨日期重名按提示指定 brief 路径。默认重新读取保存的正文文件，保留当前拼装内容用 `--keep-brief`。再次指定 `--to gpt` 不会自动重置有效旧档（如 Astra），旧单沿用的已停派档位（Luna）会自动升为 Sol（保持原服务档，不自动开启 fast）；开关 fast 用 `--fast` / `--no-fast`。

`fleet-go amend` 用新口径整节覆盖 brief 的「当前有效口径」，上一版整份归档到 `<名>.brief.history.md`；每次写完整口径，不写增量。加 `--say` 时在途任务收到插话，终态任务按新 brief 重派。`--restart` 只在证实目标 run 已停止后启动新 run。已出最终报告的单不在原单上重派：`amend --say`、`amend --restart`、`relaunch` 会拦下并给出 `fleet-go new <新名> --rework-of <原单名> --goal "<返修要求>"`，开全新 brief、全新会话的返修单。上一轮是拒做或疑似拒做时，门禁按[派单纪律](dispatch-discipline.md#常见授权与边界写法)放行与拦截（`relaunch` 亦支持 `--model`）。brief 门禁与 `lint` 最高优拦截指令冲突（叫停语冲突、多节续做/裁定堆叠）。修改授权、动作和模型参数时核对保存的元数据；插话不会切换正在运行的模型。调遣令停用会拦截启动或重派，经授权可用 `--override-order` 并记录理由。

Codex 自动续做按实质进展判断：仅新提交、改动文件、产物文件、具名验收行状态变化或外部等待状态变化算进展，报告文字改写不算；连续两轮无实质进展停止续做，verdict 标 `needs-review` 并在结果写明「无进展停续做，交派单方裁定」，有效外部等待（`fleet park`、等待流水线）豁免。具名验收只处理本单明确「未过」项，外部或下游依赖与换班由对应 owner 接手，缺报告行先复核。可用 `FLEET_NO_CONTINUE=1` 关闭自动续做。有在途子单或未答求助时按总管守护处理（见 dispatch-discipline「总管与时间关键步骤」），不以无进展结束。

## 发布适配器

使用 `fleet land` 的项目从运行时适配器读取 `requireMainClone`、`requirePush` 和 `pipelineMode`（`trigger` 或 `watch`）。检查、流水线和回读由适配器提供。派单前在项目场景确认实际目标、适配器及发布授权。

## 执行位置与读回

默认远端执行，参数仍用 `--on mini`。Mini 不可达时先自动执行一次 `mm --refresh` 重检连接再判定；仍不可用时补齐路径、同步或工具。确需本机用 `--on local` 并传 `--local-reason`。已在 Mini 本机运行且未显式指定 `--on mini` 时，自动识别本机并填好 `--on local` 及默认理由（不放宽授权）。配置用 `FLEET_MINI_HOME`、`FLEET_MINI_BIN`、`FLEET_MINI_SSH_HOST`、`FLEET_SOURCE_REPO`，或在 `~/.agent-fleet/mini.json`（示例见 `agent-fleet/mini.example.json`）用 `remote_home`、`bin`、`local_home`、`mm`、`hostname`、`ssh_host`、`source_repo`。环境变量优先。远端执行机设置 `FLEET_MACHINE=mini`、设置 `FLEET_MINI_HOSTNAME` / 配置 `hostname`，或让 `mini.json` 的 `local_home` 与 `remote_home` 均指向当前家目录以识别本机。

`fleet-go status` 默认显示非终态和最近一小时任务，`--all` 看全部历史。远端状态取不到时检查 stderr。`fleet-go read` 按任务名读取报告，选 `--report`、`--result` 或 `--log`，可加 `--head` 或 `--pull`。机器汇总看 `fleet status --running --json`，历史汇总看 [账本](ledger.md)。

编码池、轻量池分别按 `FLEET_CODE_CAPACITY`、`FLEET_LIGHT_CAPACITY` 排队，也可用 `FLEET_SLOT_CAPACITY` 设置共用上限。额度限频看 `FLEET_CODEX_QUOTA_LIMIT` 和调遣令。只有在确认旧进程及写入状态后才重派占用同一工作树的任务。

## 登记子代理复核记录

由主会话内子代理完成的只读复核，先将报告落盘到 `~/.agent-fleet/reports/` 下（含 `## 结论` 与 `Gate-Review:` 签字行），再用 `fleet-go review record` 登记为与 fleet 只读复核单兼容的 `~/.agent-fleet/runs/<runId>.json` 供合并门禁核验：

```sh
fleet-go review record --repo <owner/repo> --pr <号> --head <40位SHA> --report ~/.agent-fleet/reports/YYYY-MM-DD/<名>.md --reviewer opus-subagent --for <maker 任务名或 runId> [--json]
# 确无 maker run 时用 --no-maker <理由> 替代 --for（理由写入记录）
```

登记前会逐项校验：仅限非 fleet 任务环境调用（检测到 `FLEET_SLOT_RUN_ID`、`FLEET_DETACHED_RUN_ID`、`FLEET_PARENT_RUN_ID` 任一非空即拒）、`--reviewer` 仅接受 `^(opus|sonnet|fable|haiku)-subagent$`、`--for` 与 `--no-maker <理由>` 必选其一且互斥（传 `--for` 时同时校验复核执行者与 maker 执行者不同）、报告位于 `~/.agent-fleet/reports/` 下且无越界符号链接、报告含 `## 结论` 与唯一的 `Gate-Review`（或 `Website-Gate-Review`）签字行且仓库/PR/SHA 与参数一致、`gh pr view` 读到的 PR 当前头 SHA 等于 `--head`。任一不符即拒绝登记。登记时计算报告原文 SHA-256 写入 `reportSha256`，并按结论与 `must-fix` 写 `verdict`（结论为「不可放行」或 `must-fix≠0` 时不写 `ok`）。

注意：设了 `AGENT_FLEET_RUNS_DIR` 时记录会写入自定义目录而非 `~/.agent-fleet/runs/`，合并门禁读不到记录，会拒绝合并（该变量仅用于测试隔离）。
