# Codex App 原生派单

仅在 **Codex App 主会话**读本文件；Codex CLI、Claude 等按 [SKILL.md](../SKILL.md) 走 Fleet CLI。

- **默认用原生子智能体**：主会话只管澄清、拆单、调度、跟踪、验收与汇报；调研、分析、修改、测试和记忆写回都交子智能体。
- **何时切 Fleet CLI**：仅用户明确要 CLI，或原生做不到（跨模型、远端执行、runId 跨会话追踪）时按授权走 Fleet CLI。严格守点名；工具缺失或失败只在原渠道重试或报阻塞，不悄悄换线，也不由主会话硬接。
- **三步走**：
  1. 按 [派单纪律](dispatch-discipline.md) 过四步、写正文四块并自行脱敏，用宿主工具（如 `spawn_agent`）派发并记标识。
  2. 用 `wait_agent` / `send_message` 监听并逐条回追问、异议；超时先 `list_agents` 查状态，未结束继续等。
  3. 核对交付物、交单五项与证据；独立复核另开只读子智能体，可用 [复核提示词](codex-coding.md#可直接使用的-review-提示词)。
- **沿用与隔离**：沿用授权红线、15 分钟巡检、1 小时上限和交单五项（见 [执行手册](operations.md)、[巡检与监听](patrol-and-watch.md)），信号与交接走宿主消息，换班另开原生子智能体。不混用 `fleet-go new`、`fleet wait`、`fleet close` 或 Bash 监听。
