# 执行者不可用时的换手

按 `~/.agent-fleet/README.md`「派单分工」选执行者。用 `fleet-go relaunch <名> --to <执行者>` 换手并保留原 brief 与验收；新开任务名传 `--task-id <原任务 ID>` 归并账本。运行中任务继续到明确交接点；网络抖动确认可安全重试再同档试一次。

| 信号 | 动作 |
|---|---|
| `agy` 额度耗尽 | 两个额度池分开记：Gemini 池停用 `gemini-sub`；报 `Third-party quota reached` 只停用 `agy-claude`（`agy-sonnet`/`agy-opus`），Gemini 路由照常可选 |
| 在途超限 | 上限与能做名单见 `src/executor-caps.json`（`.env` 用 `FLEET_<执行者>_MAX_INFLIGHT` 覆盖）；超限只在名单内按擅长→负载改派，全满排队不外溢，台账记「X 超限改派到 Y（原因：擅长/负载）」 |
| 停用/不可用 | 点名「停用」通道不拦截，按 `src/executor-caps.json` 能做名单改派（复核排除原执行者），打「X 已停用，改派到 Y」并记台账；运行中报模型不可用/无权或余额不足时自动记停用（「自动：」开头）并自动改派续跑 |
| 402 与限流 | 区分额度、过载与并发；额度写调遣令并自动改派，短时限流按通道容量处理 |
| 应用内代理失败 | 核对最后产物，原会话恢复后用 `SendMessage` 接续 |
| 必需工具不可用 | 换可取同等证据的通道，否则按实缺口交回 |
| 执行者拒做或空转 | 按[派单纪律](dispatch-discipline.md#常见授权与边界写法)核实原因并换手 |

## 准入与排队自动改道

准入阶段（`fleet-go`、`src/queue.mjs`、`src/executor-caps.json`）：点名通道停用或在途达上限时，直接按能做名单擅长→负载改派（复核排除原执行者，UI 仅提示），无可用候选则留队不丢单，保留原 brief 与报告。

排队（`queued`）期间每分钟复核（`src/reroute.py`）：执行者停用、Codex 满额、近 2 单连报额度/鉴权/通道不可用或超限时自动改派（`relaunch --keep-brief`），原单记 `stopped`，`fleet wait` 自动跟进；无候选留队记 `queueBlocked` 由巡检报出（`FLEET_REROUTE=0` 可关）。

`fleet-go order show/set/clear` 管理调遣令；机读额度与通道不可用失败自动记停用（`QUOTA_RULES`）。Codex 满额有积分用 `order credits on|off|show` 放行，真报额度失败自动关闭。

## 应用内代理

仅在需要应用内工具、登录态或 MCP 时选用，显式指定模型并保持原授权。满并发先等通知或换手，回退后记实际模型与产物。普通执行者不往下派单；授权总管按 brief 分工。
