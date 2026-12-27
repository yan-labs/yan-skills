# Codex App 原生派单

仅 **Codex App 主会话**适用：

- **默认用原生子智能体**：主会话只管拆单、调度和验收；调研、改码、测试和写记忆都派子智能体（如 `spawn_agent`），不混用 `fleet-go new`、`fleet wait`、`fleet close` 或 Bash 监听。
- **何时切 CLI**：仅用户明确要 CLI，或原生做不到（跨模型、远端执行、跨会话 `runId` 追踪）时按授权走 CLI。工具缺失或失败只在原线重试或报受阻，不悄悄换线，也不由主会话硬做。
- **流程**：按 `dispatch-discipline.md` 写单并自行脱敏后派发；用 `wait_agent` 和 `send_message` 监听答疑（超时先 `list_agents` 查完续等）；按 `operations.md` 核五项与证据，独立复核另开只读子智能体套 `codex-coding.md` 的 review 提示词。遵守 15 分钟巡检和 1 小时换新子智能体。
