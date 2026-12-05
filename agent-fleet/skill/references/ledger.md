# 账本与 score（给以后测试和调整派单顺序留痕）

每个 fleet run 到终态时，自动往 `~/.agent-fleet/ledger.jsonl` 追加一行 JSON（单文件、只追加，不改 `runs/*.json` 旧记录）。账本只放元数据：任务名、执行者、结果、时长、失败分类、配对关系，不放任务正文、结果正文、凭据、用户标识。写账本失败一律吞掉，不影响任务结果。`mock` 与 `run-many` 批量父记录不进账本。

## 字段（v2，向后兼容 v1 旧记录）

| 字段 | 含义 |
|---|---|
| `runId` `taskId` `name` | run 标识、任务级归并 ID（同一单的续做、relaunch、换班、改派共享同一个 `taskId`，由 `fleet-go new` 持久化到 `.brief.json` 或由 `resumedFrom`/同名链继承，也可用 `fleet-go new --task-id` 显式指定）与任务名。 |
| `task` | 截至当前 run 的任务级累计快照 `{taskId, firstOutcome, finalOutcome, runCount, totalDurationSec, totalContinues, executors, firstRunId, lastRunId, switched}`。账本保持单文件只追加，不改旧行。 |
| `date` `startedAt` `finishedAt` `durationSec` | 本机日期、起止时间、秒数。僵尸记录的时长不可信，score 不用时长。 |
| `executor` | 后台 Codex 默认 Terra，GPT 执行者族为 `terra` `sol` `astra`，另保留已停派的历史档位标签 `luna` 供旧账本统计；主要通道还有 `grok` `gemini` `gemini-sub` `sonnet` `opus` `haiku` `fable` `jev`。官方 API、网关、Codex 通道统一归并（如 `openai-gpt-sol` 记为 `sol`，历史 `openai-gpt-terra` 记为 `terra`）。 |
| `model` `route` `effort` `serviceTier` | 实际模型、真实执行路由（如 `agy`、`kollab-gateway-copy`、`gpt-6.1-sol`、`grok-cli:...`）、推理档位（Codex 的 medium/xhigh 等，读不到为空）、服务档位（Codex 开启 fast 时为 `priority`，否则为空）。 |
| `level` | 难度档 `L1`–`L4`，由 `fleet-go new --level` 传入，缺省为空。L1 单文件/小脚本，L2 单模块，L3 跨模块或根因定位，L4 生产高风险或架构级（总管按 L4）。 |
| `orderOverride` | 派单时用 `--override-order` 放行了被调遣令「停用」的执行者，这里记放行理由；平时为空。 |
| `type` | `work`（默认）`review` `orchestrate` `media` 等。`--type` 显式传；`--review` / `--for` 或 `rv-*` / `*-review` 自动记 `review`，`--make` 记 `media`，名字含 orchestrat 记 `orchestrate`。 |
| `status` `verdict` `outcome` | fleet 终态、verdict、折算结果：`complete`（真完成）/ `partial` / `failed` / `stopped` / `handoff`。当前依据 verdict 和 pending 折算，旧记录回填可参考报告结论。 |
| `pending` | `none`、`external`、`downstream`、`rolled-back`、`handoff`。verdict 为 ok 时，非 none 值也作为 outcome。 |
| `failureCategory` | 非完成/非正常换班 run 必填的 8+1 失败大类：`program-bug`（程序误判/程序 bug）、`quota`（额度/容量）、`auth`（授权/凭据）、`env-tool`（环境/工具/网络/超时/地区限制）、`external-wait`（等外部）、`brief-unclear`（brief 不清）、`executor-capability`（执行者能力：验收未过/零工具/拒做/控制 token 等）、`stopped`（人为停止）、`unknown`（未知，必附脱敏 `failureEvidence`）。`complete` 与正常 `handoff` 为空。**源头结构化**：各 runner / verdict / detach 在失败源头写入 `failureSignal`（`category` + `code` + 脱敏单行 `raw` + `source`），账本、调遣令（`order.py` / `order-hook.mjs` / `mini.py`）和 `stats` 只读结构化字段，不再扫 stdout、模型正文、工具输出或进度流；拿不到结构化信号一律记 `unknown`，不猜。 |
| `failure` | 旧兼容失败原因分类：`quota`、`capacity`、`zombie`、`stopped`、`auth-gateway`、`capability`、`unknown`。ok 与 partial 为空。前五项都是非能力因素，供 `score` 兼容使用。 |
| `failureReason` `failureSource` | 细粒度结构化失败/未达标原因枚举：`program-bug`、`zombie`、`quota`、`capacity`、`auth`、`env-location`、`env-tool`、`network`、`timeout`、`external-wait`、`brief-unclear`、`acceptance-gap`、`zero-tool`、`refusal`、`control-token`、`skill-intro`、`max-turns`、`empty-result`、`suspect`、`no-progress`、`stopped`、`unknown`；`complete` / 正常 `handoff` 时为空。`failureSource` 标注产出结构化信号的源头（如 `agy-runner`、`code-runner`、`grok-runner`、`run-task`、`verdict`、`detach`）。 |
| `conclusionSummary` `failureEvidence` | 脱敏且限长的单行结论摘要（≤240 字）与失败证据摘要（≤300 字，非完成 run 必填），不依赖会被清理的 `result.md`。 |
| `toolCalls` | 本单工具调用总数（整数；`agy` agent 模式按 stream-json 与日志去重计步，旧记录或无结构化日志时为空）。 |
| `externalWait` | 外部等待对象 `{waiting: boolean, reason: string|null}`，记录是否命中 `park`、流水线等待或验收等外部状态及脱敏分类原因（不落命令/URL 参数或密钥）。 |
| `acceptance` | 具名验收各状态计数对象 `{passed, failed, external, downstream, rolledBack, na, missing, total}`，非具名验收单为空，不落验收正文。 |
| `promptTemplate` | 样板版本与角色标记（如 `v2/executor/sol`、`v2/orchestrator/orchestrator`、`copy/voice`），缺省为空。 |
| `reroute` | 改派原因分类（如 `relaunch:gpt->grok`、`relaunch-after-capacity`），无改派为空。 |
| `continues` | Codex 续做闸门续做次数。 |
| `prevRunId` `prevExecutor` `prevFailure` | 同名上一个 run（或 `resumedFrom`）及其执行者、失败原因：看得出谁换手、为什么换。 |
| `reviewOf` `reviewOfTaskId` `reviewOfRunId` `reviewOfExecutor` `pairSource` | 复核单（含 `rv-*` / `rv2-*` / `*-rv` / `*-review`）对应的被复核 maker 任务名、maker 任务 ID、maker 最近 runId、maker 执行者及配对来源（`explicit` 或 `inferred`）。 |
| `blockers` `reviewVerdict` | 复核结论里的必修项数与结论（`pass`/`fail`/`partial`），无结论为空。 |
| `report` `tokens` `costUsd` | 报告路径（`~` 缩写）、token 总量、费用（有就记）。 |
| `backfilled` | 回填行为 `true`，实时写入为 `false`。旧记录缺少新增字段时读取、`score` 与 `stats` 均兼容不报错。 |

## 复核结论识别

复核结论只读报告「## 结论」第一行的开头词（写法见 [report-guide](../templates/blocks/report-guide.md)）：「不可放行」记 `fail` 并取首行里的必修项数，「可放行」「无必修」记 `pass`，「部分复核」记 `partial`；句中出现的「可放行」不算。历史 `LEDGER: blockers=<n> verdict=<pass|fail|partial>` 尾注仍优先兼容。

## 配对

复核单用 `fleet-go new <名字> --for <被复核任务名> ...` 显式关联（会自动带上 maker 的 `for_task_id`）；没写 `--for` 时按名字推测（去掉 `rv`/`rv2`/`review`/`recheck` 词与末尾 `r2` 轮次或 `-2` 重跑后缀，精确同名或唯一的「候选名-」前缀，且被复核任务更早开始、不是复核单），并记录 `reviewOfTaskId`、`reviewOfRunId`、`reviewOfExecutor`。推测不到就留空，宁可空不乱配。

## Claude 子代理

Agent 工具拉起的子代理（executor-*、general-purpose 等）由 SubagentStop 钩子 `~/.claude/hooks/ledger-subagent.py` 记账，零模型调用：`route=claude-sub`、`runId=sub-<agent_id>`、`backfilled=false`。耗时拆分按 transcript 的 tool_use/tool_result 时间戳算：`cmdMs` 为工具并集时长，`waitMs`/`pollCount` 为命中等待模式（sleep、`fleet wait`、`fleet-go new`、write_stdin）的 Bash 命令，`modelMs`=总时长-cmdMs，`queuedMs`=0，`activeMs`=总时长-waitMs，`timeSource` 注明 wait 为命令模式估计。`tokens` 只计 input+output+cache_creation，不含 cache_read。读不到报告时 `outcome` 为 null（不是 complete）。历史回填：`python3 ~/.claude/hooks/ledger-subagent.py --backfill --days 14`（按 runId 去重，可重复跑）；已记账行重算：`--recompute --days 14`（先备份，只改 claude-sub 行）。

## 命令

- `fleet-go stats [--since 14d|YYYY-MM-DD] [--until YYYY-MM-DD] [--json]`：按**任务 × 执行者段**汇总各经手执行者的段完成率（每个经手执行者的一段连续运行算一次尝试：最后一段按任务终态计，交出前的非完成与失败原因计在原执行者头上、正常 `handoff` 不计入失败表，首次完成只归首位执行者第一段），并**另列任务级最终结果汇总**（最终完成、部分、失败、停止、等外部、终态 handoff 与终态归属 `终态完成/总`）、段内返工、续做次数、复核打回（含必修项）、跨手（入/出）、中位段时长与 8+1 失败原因分布；兼容 v1 旧记录（旧记录按 `prevRunId`/同报告或同日归并，避免跨天不同报告同名误并，未回填的缺因行记「未知」）。
- `fleet-go score [--since YYYY-MM-DD] [--until YYYY-MM-DD]`：按运行级汇总做活与复核者计数（样本少于 8 标「样本不足」）。
- 在 agent-fleet 目录运行 `node bin/fleet-ledger-backfill.mjs --days 14 --dry-run` 预览历史回填。

`score` 分「做活」与「复核者」两张表：运行数（任务数）、剔除非能力因素后的样本、真完成 / 部分 / 失败、各类剔除计数、被复核次数与必修项均值（带 n），样本少于 8 标「样本不足」。不设总分权重，只给计数；总分口径由人按 `~/.agent-reports/` 里的评分卡方法另行决定。

回填只读 `~/.agent-fleet/runs/*.json`，把窗口内、账本里还没有的 run 追加为 `backfilled:true`；按 `runId` 去重，重复运行行数不变。回填的 `level` 为空、`blockers` 为空（旧复核没有尾注）、`outcome` 对只在报告里自述部分完成的旧 run 可能偏乐观。测试挪走 `AGENT_FLEET_RUNS_DIR` 时不写真实账本，需要时另设 `AGENT_FLEET_LEDGER`。
