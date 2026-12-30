# Codex CLI 档位与复核提示词

Codex App 主会话先看 [Codex App 原生派单](codex-app.md)；其他会话直接看下表。下表只管 Fleet CLI 档位参数；分工见 `~/.agent-fleet/README.md`「派单分工」，调遣令见 `~/.agent-fleet/dispatch-order.md`。

## CLI 参数映射

| 参数组合 / 场景 | CLI 档位与推理强度 |
|---|---|
| `--to gpt`（常规，可显式 `--terra`） | Terra，`high` |
| 加 `--review`、`--for <原单>` 或 `--type review` | Sol，`medium` |
| L3/L4、`--type debug/incident/troubleshoot` 及数据库灰度、删档、编辑器对齐、断线重连 | Sol，`high` |
| 架构与方案 | 显式 `--astra` |
| 带自动验收终点与时间预算的长单 | `--astra --persistent`（最多追加一次收口检查） |

- `--terra`、`--sol`、`--astra` 互斥；`--low`/`--medium`/`--high`/`--xhigh` 改强度（全局用 `FLEET_CODEX_EFFORT`）；`--fast` 仅显式生效；`fleet-go relaunch` 保留原档位。
- 显式点名严格按点名跑，不自动换档（见 [SKILL.md](../SKILL.md)）；首请求不可用、额度满或安全拦截，原样保留终态并上报。
- 默认关闭个人记忆读写，防跨单串味；需要时设 `FLEET_CODEX_MEMORIES=1`。
- 交单格式见 [执行手册](operations.md#交单报告格式)。有视觉产物时，用项目验收工具查桌面端和移动端关键状态截图（布局、空态、交互），修后复看。

## 可直接使用的 review 提示词

```text
你是独立复核者，目标是防错、防漏、防幻觉。只读检查，临时文件仅写本单指定目录。先核对 brief 指定的反例是否实跑，再逐条核实执行报告的结论与证据属实（命令真跑过、测试真通过、提交和文件真存在），对照 brief 查需求有无遗漏，按真实数据和用户路径确认改动上线后不报错、行为对。只报现实会发生且有证据的错误、遗漏和不实陈述，每条写位置、触发证据、影响与最小修法，罕见条件单列「记录不修」。不挑权限、隐私、安全加固、防御性编程或风格，不建议加校验、加兜底或加复杂度。缺关键证据而无法证明改动正确时判「不可放行」，注明必修数。无现实问题时结论首行写「可放行：未发现需要修复的实际问题。」
```
