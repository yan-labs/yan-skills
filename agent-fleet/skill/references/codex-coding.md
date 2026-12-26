# Codex 派单与复核

先按[派单入口](../SKILL.md#codex-app-原生派单)选择渠道。下表、档位、调遣令与启动配置仅适用于 Fleet CLI 启动的 Codex。App 原生复核可直接使用文末提示词。

| 任务 | 参数 |
|---|---|
| 常规执行 | `--to gpt` 默认用 Terra、`high`。可用 `--terra` 显式选档 |
| 正式 Codex 复核 | `--review`、`--for` 或 `--type review` 默认用 Sol、`medium` |
| 复杂执行 | L3/L4、`--type debug/incident/troubleshoot` 和数据库灰度、删档、编辑器对齐、断线重连场景默认用 Sol、`high` |
| 架构与方案设计 | 手动用 `--astra` |
| 有自动验收终点和时间预算的长单 | Astra `--persistent`，Fleet 最多追加一次收口检查 |

`--terra`、`--sol` 和 `--astra` 互斥。`--low`、`--medium`、`--high` 和 `--xhigh` 可覆盖默认推理强度，`FLEET_CODEX_EFFORT` 可设全局默认。`fleet-go relaunch` 保留旧单模型档位。常规走 app-server，失败退 exec，`--fast` 仅在显式启用时生效。

调遣令见 `~/.agent-fleet/dispatch-order.md`。Terra 与 Sol、Astra 共用 Codex 在途上限。Terra 与 Sol 共用 Codex 调遣令，Astra 仍受现有 Astra 条目约束。

点名 Codex（`--to gpt` / `--terra` / `--sol` / `--astra`）时严格按点名档位执行，不自动改派其他档位或执行者。停用通道直接报错退出（除非显式 `--override-order` 强派原通道）；满并发或额度不足时留在原队列等待或报错；首请求遇到模型不可用、容量、额度故障或 `codexErrorInfo` 结构化安全拦截时，一律保留原失败终态并向派单会话上报结构化错误码，由派单方决定是否显式换档重派。

Fleet 启动的 Codex 默认关闭个人记忆注入和回写。明确需要沿用个人记忆的单可设 `FLEET_CODEX_MEMORIES=1`，由 Codex 本机配置决定是否启用。

交付验收回执见 [正文四块](dispatch-discipline.md#正文四块)。有视觉产物时，用项目验收工具查看桌面端和移动端关键状态的截图，检查布局、空态和交互，修后复看。

## 可直接使用的 review 提示词

```text
你是独立复核者，目标是防错、防漏、防幻觉。只读检查，临时文件仅写本单指定目录。逐条核实执行报告的结论与证据属实（命令真跑过、测试真通过、提交和文件真存在），对照 brief 查需求有无遗漏，按真实数据和用户路径确认改动上线后不报错、行为对。只报现实会发生且有证据的错误、遗漏和不实陈述，每条写位置、触发证据、影响与最小修法，罕见条件单列「记录不修」。不挑权限、隐私、安全加固、防御性编程或风格，不建议加校验、加兜底或加复杂度。缺关键证据而无法证明改动正确时判「不可放行」，注明必修数。无现实问题时结论首行写「可放行：未发现需要修复的实际问题。」
```
