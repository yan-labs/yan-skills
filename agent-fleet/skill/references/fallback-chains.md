# 执行者不可用时的换手

谁接替谁以 `~/.agent-fleet/README.md` 为唯一真源（速查见[执行者与选人](executors.md)）；本页只讲换手时怎么做。订阅 CLI 失败直接报错，由派单方按顺位改派；Apily 的 `apily` 调遣令通道独立于 `gemini`/`gemini-sub`。先读调遣令和全局索引。新任务按当前顺位换手，用 `fleet-go relaunch <名> --to <执行者>` 显式换手并保留原 brief 与验收（若另起新名改派，给 `fleet-go new` 传 `--task-id <原单 task_id>` 归并账本任务）。正在运行的任务继续到明确交接点。遇到网络抖动先查目标，确认可安全重试再同档试一次。

| 信号 | 动作 |
|---|---|
| `agy` 额度耗尽（自动暂停约 5 小时） | 调遣令自动停用 `gemini-sub`，新派单自动落到 Apily Neon（`--model apily-neon --xhigh`）；已失败的单用 `fleet-go relaunch <名> --to gemini --model apily-neon --xhigh` 改走 Apily Neon |
| 容量不足或并发满 | `agy` 默认并发 20（`FLEET_AGY_MAX_PARALLEL`）；席位满时自动排队、打明确提示并在 `fleet status` 显示 `queued`，急单可改派 `--to gemini --model apily-neon --xhigh` |
| 402 与限流 | 先区分账户额度、模型过载、请求预算和并发限制。额度更新写调遣令，短时限流按通道容量处理 |
| 应用内代理后台失败 | 检查最后的证据和产物。原会话恢复后可用 `SendMessage` 接续 |
| 必需工具不可用 | 换能取得同等证据的通道，否则按实际缺口交回 |
| 执行者拒做或空转 | 关旧会话开新会话重派，先提高思考档，还不行在 `agy` 和 Apily Neon 之间换；细则见[派单纪律](dispatch-discipline.md#常见授权与边界写法) |

## 排队单自动改道

排队（`queued`）期间，监督器每分钟核一次本单执行者（实现 `src/reroute.py`）：调遣令里是 `停用`、Codex 用量已满，或该执行者最近 2 张终态单都报额度、402 或鉴权失败，就算不可用，立即按本单角色的换手顺位（默认、复核、巡检，见 `src/routing.py`）挑第一个可用候选，用 `fleet-go relaunch <名> --to <执行者> --keep-brief` 改派。已绑定原会话的续跑单不改道，其他显式点名的单同样改道；只管排队阶段，不拦启动，已开跑的单不动。改道记录一行（原执行者、新执行者、原因、原 runId），写进 brief，新单结束后再补进报告；原单记 `stopped`，`fleet wait` 会跟到新单。没有可用候选或不是 `fleet-go` 派的单留在队里并记 `queueBlocked`，由巡检报出：`patrol --summary` 和 `fleet-line-check` 的零进展表都按全机列出排队超 15 分钟或排在不可用执行者上的单。临时关闭用 `FLEET_REROUTE=0`。

`fleet-go order show` 读取调遣令。额度失败命中机读规则时由 fleet 更新状态，运行在 fleet 之外的通道需手工记录。按 `fleet-go order set --help` 填执行者、状态、期限和抽象原因，实际恢复后可用 `fleet-go order clear`。额度判定查实现中的 `QUOTA_RULES`。

Codex 订阅额度显示满、但账户里还有积分时，用 `fleet-go order credits on [--until <时间>] [--reason "原话与日期"]` 打开积分开关（`off` 关闭，`show` 查看；开关文件 `~/.agent-fleet/codex-credits.json`，省略 `--until` 取额度重置时间）：开着且未到期时，额度快照满不再让 Codex 单排队、也不再改道（`order show` 会列出开关）。真报额度、402 或鉴权失败的旧逻辑照旧：积分开着仍报额度失败会自动关掉开关，并照常写停用令。

## 应用内代理

需要应用内工具、登录态或 MCP 时，才选择有相应能力的执行者。调用时显式指定模型，保持原授权边界。并发满先等通知或按全局顺位换手。回退后在报告记实际模型和保留的产物。普通执行者不继续派单；授权总管按 brief 分工。
