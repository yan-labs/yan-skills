# Codex App 原生派单

仅 **Codex App 主会话**用；其他按 [SKILL.md](../SKILL.md) 走 CLI。

- **默认 `spawn_agent`**：主会话只澄清、拆单、调度、验收、汇报；调研、改码、测试、写记忆全派子智能体。缺工具直接报阻，禁切 CLI、伪造派单或主会话代做；原生单禁混 `fleet-go new`/`fleet wait`/`close` 或虚构 `runId`。
- **切 CLI**：仅用户明要 CLI，或需跨模型、远端、跨会话 `runId` 工单时按授权用 CLI；严守点名，停用或败只原线重试或报阻，禁换原生或他模。
- **三步**：按 [派单纪律](dispatch-discipline.md) 写单自脱敏→`wait_agent`/`send_message` 答疑（超时 `list_agents` 续等）→按 [执行手册](operations.md) 验收，另开只读子智能体套 [复核词](codex-coding.md#可直接使用的-review-提示词)；守 [15m 巡检](patrol-and-watch.md) 与 1h 换新子智能体。
