# 执行者不可用时的换手

按 `~/.agent-fleet/README.md`「派单分工」选执行者。用 `fleet-go relaunch <名> --to <执行者>` 换手并保留原 brief 与验收；新开任务名传 `--task-id <原任务 ID>` 归并账本。运行中的任务继续到明确交接点；网络抖动确认可安全重试再同档试一次。

| 信号 | 动作 |
|---|---|
| `agy` 额度耗尽 | 调遣令暂停 `gemini-sub` 约 5 小时，省略 `--to` 的新单由自动路由选人 |
| 并发满 / Neon 超限 | 满席排队（`fleet status` 记 `queued`）；Neon 默认在跑 8（`FLEET_NEON_MAX_PARALLEL`）、排队 4（`FLEET_NEON_MAX_QUEUED`），超限不拦截，自动改派当前最闲的其他可用执行者并打一行提示、台账记「Neon 超限改派到 X」 |
| 402 与限流 | 区分额度、过载与并发；额度写调遣令，短时限流按通道容量处理 |
| 应用内代理失败 | 核对最后产物，原会话恢复后用 `SendMessage` 接续 |
| 必需工具不可用 | 换可取同等证据的通道，否则按实缺口交回 |
| 执行者拒做或空转 | 按[派单纪律](dispatch-discipline.md#常见授权与边界写法)核实原因并换手 |

## 排队单自动改道

准入阶段（`src/queue.mjs` + `src/executor-caps.json`）：Neon 达到运行与排队上限时，新单在锁内即时改派到当前在途最少的可用执行者，保留原 brief、授权与报告路径，台账记「Neon 超限改派到 X」（其余全不可用时留在队里，不拦截）。

排队（`queued`）期间，监督器每分钟复核一次（`src/reroute.py`）：执行者被调遣令 `停用`、Codex 用量满、近 2 张终态单连报额度/402/鉴权失败，或 Neon 排队超限时，自动按顺位或最闲候选改派（`fleet-go relaunch --keep-brief`）。绑定原会话的续跑单和已开跑单不动，其他显式点名同样改道；改道行写入 brief 并在新单结束后补进报告，原单记 `stopped`，`fleet wait` 自动跟进。无可用候选或非 `fleet-go` 单留队并记 `queueBlocked`，由 `patrol --summary` 与 `fleet-line-check` 列出（含排队超 15 分钟）。临时关闭设 `FLEET_REROUTE=0`。

`fleet-go order show/set/clear` 管理调遣令；机读额度失败自动记停用（见 `QUOTA_RULES`），fleet 外通道手工记录。Codex 订阅满但有积分时用 `fleet-go order credits on|off|show`（`~/.agent-fleet/codex-credits.json`）放行排队与改道；开启期间真报额度/402/鉴权失败会自动关闭并写停用令。

## 应用内代理

仅在需要应用内工具、登录态或 MCP 时选用，显式指定模型并保持原授权。满并发先等通知或换手，回退后在报告记实际模型与产物。普通执行者不往下派单；授权总管按 brief 分工。
