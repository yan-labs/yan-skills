# 执行者不可用时的换手

按 `~/.agent-fleet/README.md`「派单分工」选执行者。用 `fleet-go relaunch <名> --to <执行者>` 换手并保留原 brief 与验收；新开任务名传 `--task-id <原任务 ID>` 归并账本。运行中任务继续到明确交接点；网络抖动确认可安全重试再同档试一次。

| 信号 | 动作 |
|---|---|
| `agy` 额度耗尽 | 两个额度池分开记：Gemini 池停用 `gemini-sub`；报 `Third-party quota reached` 只停用 `agy-claude`（`agy-sonnet`/`agy-opus`），Gemini 路由照常可选 |
| 在途超限 | 统一上限与擅长表见 `src/executor-caps.json`（`.env` 用 `FLEET_<执行者>_MAX_INFLIGHT` 覆盖）；超限不拦截，按擅长→负载改派并打提示，全满排到最少者队里，台账记「X 超限改派到 Y（原因：擅长/负载）」 |
| 402 与限流 | 区分额度、过载与并发；额度写调遣令，短时限流按通道容量处理 |
| 应用内代理失败 | 核对最后产物，原会话恢复后用 `SendMessage` 接续 |
| 必需工具不可用 | 换可取同等证据的通道，否则按实缺口交回 |
| 执行者拒做或空转 | 按[派单纪律](dispatch-discipline.md#常见授权与边界写法)核实原因并换手 |

## 排队单自动改道

准入阶段（`src/queue.mjs` + `src/executor-caps.json`）：任一执行者「在跑+排队」达上限时，在锁内即时按任务擅长表选在途最少者改派（复核不派回原执行者，UI 仅提示不改派），保留原 brief、授权与报告；全满时排到最少者队里不丢单。

排队（`queued`）期间，监督器每分钟复核（`src/reroute.py`）：执行者被停用、Codex 用量满、近 2 单连报额度/402/鉴权失败或超限时自动改派（`fleet-go relaunch --keep-brief`）。绑会话续跑与已开跑单不动，其余显式点名同样改道；改道行写入 brief 并在新单结束后补进报告，原单记 `stopped`，`fleet wait` 自动跟进。无候选或非 `fleet-go` 单留队记 `queueBlocked`，由 `patrol --summary` 与 `fleet-line-check` 报出。临时关闭设 `FLEET_REROUTE=0`。

`fleet-go order show/set/clear` 管理调遣令；机读额度失败自动记停用（见 `QUOTA_RULES`）。Codex 订阅满但有积分时用 `fleet-go order credits on|off|show` 放行，期间真报额度失败自动关闭并停用。

## 应用内代理

仅在需要应用内工具、登录态或 MCP 时选用，显式指定模型并保持原授权。满并发先等通知或换手，回退后记实际模型与产物。普通执行者不往下派单；授权总管按 brief 分工。
