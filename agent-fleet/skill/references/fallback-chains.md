# 执行者不可用时的换手

谁接替谁以 `~/.agent-fleet/README.md` 为唯一真源（速查见[执行者与选人](executors.md)）；本页只讲换手时怎么做。订阅 CLI 失败直接报错，由派单方按顺位改派；Apily 的 `apily` 调遣令通道独立于 `gemini`/`gemini-sub`。先读调遣令和全局索引。新任务按当前顺位换手，用 `fleet-go relaunch` 保留原 brief 与验收（若另起新名改派，给 `fleet-go new` 传 `--task-id <原单 task_id>` 归并账本任务）。正在运行的任务继续到明确交接点。遇到网络抖动先查目标，确认可安全重试再同档试一次。

| 信号 | 动作 |
|---|---|
| `agy` 额度耗尽（自动暂停约 5 小时） | 调遣令自动停用 `gemini-sub`，新派单自动落到 Apily Neon（`--model apily-neon --xhigh`）；在途失败单用 `fleet-go relaunch` 改走 Apily Neon |
| 容量不足或并发满 | `agy` 默认并发 10（`FLEET_AGY_MAX_PARALLEL`）；席位满时自动排队、打明确提示并在 `fleet status` 显示 `queued`，急单可改派 `--to gemini --model apily-neon --xhigh` |
| 402 与限流 | 先区分账户额度、模型过载、请求预算和并发限制。额度更新写调遣令，短时限流按通道容量处理 |
| 应用内代理后台失败 | 检查最后的证据和产物。原会话恢复后可用 `SendMessage` 接续 |
| 必需工具不可用 | 换能取得同等证据的通道，否则按实际缺口交回 |
| 执行者拒做或空转 | 关旧会话开新会话重派，先提高思考档，还不行在 `agy` 和 Apily Neon 之间换；细则见[派单纪律](dispatch-discipline.md#常见授权与边界写法) |

`fleet-go order show` 读取调遣令。额度失败命中机读规则时由 fleet 更新状态，运行在 fleet 之外的通道需手工记录。按 `fleet-go order set --help` 填执行者、状态、期限和抽象原因，实际恢复后可用 `fleet-go order clear`。额度判定查实现中的 `QUOTA_RULES`。

## 应用内代理

需要应用内工具、登录态或 MCP 时，才选择有相应能力的执行者。调用时显式指定模型，保持原授权边界。并发满先等通知或按全局顺位换手。回退后在报告记实际模型和保留的产物。普通执行者不继续派单；授权总管按 brief 分工。
