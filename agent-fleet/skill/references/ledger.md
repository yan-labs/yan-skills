# 账本与 score

每个 fleet run 到终态时自动向 `~/.agent-fleet/ledger.jsonl` 追加一行 JSON（只追加元数据，不写正文与凭据，写失败不影响任务；`mock` 与 `run-many` 父记录不进账本）。

## 核心字段（v2，兼容 v1）

- **标识与任务归并**：`runId`、`taskId`（同单续做/relaunch/换班/改派共享，可 `--task-id` 指定）、`name`、`task`（任务级累计快照：`firstOutcome`/`finalOutcome`/`runCount`/`totalDurationSec`/`totalContinues`/`executors`/`switched`）。
- **执行与时间**：`date`/`startedAt`/`finishedAt`/`durationSec`（僵尸时长不入 score）、`executor`（`terra`/`sol`/`astra`/`grok`/`gemini`/`gemini-sub`/`sonnet`/`opus`/`haiku`/`fable`/`jev`，兼容历史 `luna`）、`model`/`route`/`effort`/`serviceTier`、`level`（`L1`–`L4`）、`type`（`work`/`review`/`orchestrate`/`media`）、`orderOverride`、`preflow`（`前置流程：全` / `前置流程：缺`）与 `preflowMissing`。
- **结果与结构化失败**：`status`/`verdict`/`outcome`（`complete`/`partial`/`failed`/`stopped`/`handoff`）、`pending`、`failureCategory`（8+1 类：`program-bug`/`quota`/`auth`/`env-tool`/`external-wait`/`brief-unclear`/`executor-capability`/`stopped`/`unknown`）、`failureReason`（细粒度码如 `zombie`/`quota`/`capacity`/`auth`/`env-location`/`network`/`timeout`/`output-limit`/`refusal`/`zero-tool`/`acceptance-gap`/`no-progress`/`stopped`/`unknown`）、`failureSource`、`conclusionSummary`（≤240 字）与 `failureEvidence`（≤300 字，自动脱敏）。**唯一失败原因口径**：仅在明确失败时由 runner/verdict/detach 在源头根据自有错误通道（退出码、HTTP 状态、结构化错误对象、CLI stderr/协议错误）写 `failureSignal`（`src/failure-signal.mjs`），绝不扫 stdout、模型正文或工具输出；账本、调遣令与 `stats` 只读结构化字段，缺失一律记 `unknown` 不猜。
- **过程与复核配对**：`toolCalls`、`externalWait`、`acceptance`、`continues`、`reroute`、`prevRunId`/`prevExecutor`/`prevFailure`、`reviewOf*`/`pairSource`、`blockers`/`reviewVerdict`、`report`/`tokens`/`costUsd`/`backfilled`。

## 复核识别、配对与子代理

- **复核结论**：只读报告「## 结论」首行开头词（「不可放行」→ `fail` + 必修项数，「可放行」「无必修」→ `pass`，「部分复核」→ `partial`；兼容旧 `LEDGER:` 尾注）。
- **配对**：优先 `--for <原单名>` 显式关联；未传时按名字去前缀/轮次后缀唯一匹配更早的非复核单，配不准就留空。
- **Claude 子代理**：由 `~/.claude/hooks/ledger-subagent.py` 在 SubagentStop 零模型记账（`route=claude-sub`、`runId=sub-<agent_id>`）；回填/重算用 `--backfill --days 14` / `--recompute --days 14`。

## 常用命令

- `fleet-go stats [--since 14d|YYYY-MM-DD] [--until YYYY-MM-DD] [--json]`：按「任务 × 执行者段」统计段完成率、任务级最终结果、复核打回、跨手与 8+1 失败分布。
- `fleet-go score [--since …] [--until …]`：按运行级分「做活」与「复核者」两表输出计数（样本 < 8 标「样本不足」，不设总分权重）。
- 回填历史：`node bin/fleet-ledger-backfill.mjs --days 14 --dry-run`（按 `runId` 去重；测试隔离时勿写真实账本，需另设 `AGENT_FLEET_LEDGER`）。
