# Codex 派单与复核

| 任务 | 参数 |
|---|---|
| 常规执行 | `--to gpt` 默认用 Sol、`medium` |
| 单文件小改、短脚本、文档 | Sol，可用 `--low` |
| 复杂执行 | L3/L4、`--type debug/incident/troubleshoot` 或数据库灰度、删档、编辑器对齐、断线重连场景默认用 `high` |
| 正式 Codex 复核 | `--review`、`--for` 或 `--type review` 默认用 `xhigh` |
| 有自动验收终点和时间预算的长单 | Astra `--persistent`，Fleet 最多追加一次收口检查 |

手动选 Astra 用 `--astra`。旧 Astra 单用 `fleet-go relaunch` 重派时默认迁到 Sol，并显示提示。仍需持久推理时传 `--persistent`。

调遣令见 `~/.agent-fleet/dispatch-order.md`。显式档位优先，`FLEET_CODEX_EFFORT=high` 可把默认档切回高档。常规走 app-server，失败退 exec，`--fast` 仅在显式启用时生效。

`fleet-go` 派发的 Sol 新会话仅在首个模型请求失败（尚未调用工具或给出答复）时，只根据 Codex 的 `codexErrorInfo` 白名单决定改派；执行中途出现的拦截与拒绝照常上报，不自动改派。白名单覆盖模型不可用、限流、服务过载、额度用尽及 `*Policy` 结构化安全拦截（`cyberPolicy`、`bioPolicy`、`policyCapacityUnavailable`、`misalignmentPolicyViolation`）。仅有 HTTP 429 或错误文本、错误码未知以及业务失败时，保留原终态并上报派单会话。结构化错误码与 HTTP 429 同时出现时，以结构化错误码为准。

同一任务最多自动改派 Astra 一次，沿用原授权和任务说明。审计按容量（`capacity`）、模型（`model`）、额度（`quota`）或安全拦截（`policy`）记录原因，并保留 Sol 与 Astra 两边原错误码及两个运行编号。Codex、Astra 或全局停用时保留 Sol 的失败。Astra 接手后若再遭遇拒绝，以失败结束，不再换模型，并向派单会话信箱报告运行编号和服务端提供的拒绝码。

Fleet 启动的 Codex 默认关闭个人记忆注入和回写。明确需要沿用个人记忆的单可设 `FLEET_CODEX_MEMORIES=1`，由 Codex 本机配置决定是否启用。

交付验收回执见 [正文四块](dispatch-discipline.md#正文四块)。有视觉产物时，用项目验收工具查看桌面端和移动端关键状态的截图，检查布局、空态和交互，修后复看。

## 可直接使用的 review 提示词

```text
你是独立复核者，目标是防错、防漏、防幻觉。只读检查，临时文件仅写本单指定目录。逐条核实执行报告的结论与证据属实（命令真跑过、测试真通过、提交和文件真存在），对照 brief 查需求有无遗漏，按真实数据和用户路径确认改动上线后不报错、行为对。只报现实会发生且有证据的错误、遗漏和不实陈述，每条写位置、触发证据、影响与最小修法，罕见条件单列「记录不修」。不挑权限、隐私、安全加固、防御性编程或风格，不建议加校验、加兜底或加复杂度。缺关键证据而无法证明改动正确时判「不可放行」，注明必修数。无现实问题时结论首行写「可放行：未发现需要修复的实际问题。」
```
