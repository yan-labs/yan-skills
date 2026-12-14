# 执行者与选人

按 `~/.agent-fleet/README.md`「派单分工」选执行者。

用 `fleet-go order show` 查可用性；`停用` 与 `省着用` 只影响自动选人与提示，显式指定仍照派不拦截（Gemini 桌面版有独立停用令）。网关参数见 `models.config.json`，并发上限统一定义在 `src/executor-caps.json`，凭据边界见[操作细则](operations.md#凭据探测与安全边界)。

## 省略执行者参数时

`fleet-go new` 省略 `--to` 时由 `src/routing.py` 按场景和调遣令选人；`fleet code` 默认走 `agy`，额度用尽自动走 `apily-neon --xhigh`。

## 通道与参数速查

| 执行者 | 通道与派法 | 并发与额度 | 注意事项 |
|---|---|---|---|
| Apily Neon | `--to gemini --model apily-neon --xhigh` | 默认在跑 8（`FLEET_NEON_MAX_PARALLEL`）、排队 4（`FLEET_NEON_MAX_QUEUED`）；`apily` 独立通道 | 超限不拦截，自动改派最闲的其他可用执行者（保留原 brief/授权/报告，台账记「Neon 超限改派到 X」） |
| Gemini（`agy`） | `--to gemini` | 默认并发 20（`FLEET_AGY_MAX_PARALLEL`） | 默认 `xhigh`，空闲 20 分钟超时（`FLEET_AGY_IDLE_TIMEOUT_S`）；满席记 `queued` |
| Claude via `agy` | `--to gemini --model agy-sonnet` 或 `--model agy-opus` | 共用 `agy` 并发与 `gemini-sub` | 默认 `high`，`--low` 映射 `low`，状态显示 `agy:claude-*` |
| Claude | MacBook 子代理，或 `--to claude --tier <档>` | 订阅或 API | 子代理命令与代码在 Mini 执行 |
| Codex / OpenAI API | `--to gpt` / `--to openai` | 订阅或 API | [Codex 档位](codex-coding.md) · [OpenAI API 入口](openai-bridge.md) |
| Grok / JEV | `--to grok` / `--to jev` | 订阅 / API | [Grok CLI](grok-cli.md) · [JEV 结构化输出](judge.md) |

## Gemini 桌面版（仅 Mini）

与 `agy` 额度独立，默认并发 1（单对话）。示例：`fleet-go new read-doc --to gemini-app --model carbon --auth review --action 只读 --goal "概括仓库说明" --body brief.md`。Mini 只选已关联的 `~/PROJECT/kcsx/macmini`（须写明仓库路径）：关联目录只读直接读原仓，目录外临时检出并回收；改动仓库时在 `.gemini-worktrees/<仓库>/<单名>` 建独立工作树，合并后用 `fleet-go worktree prune <单名>` 回收。需运行中文 Gemini.app 与 GeminiDock（含辅助功能权限），不支持思考档位；用 `fleet-go order set gemini-app 停用|正常` 独立开关，不参与自动选人或改道。运行中用 `fleet say` 插话，结束后核对标记删除对话并回读侧栏，终态重派加 `--new-session`。

## 选复审者

`fleet-go new <复审单名> --for <原单名>` 自动附原单路径、候选 SHA、风险档与复核原则（见[独立复核](dispatch-discipline.md#独立复核)）：
- **只读参数**：另开新会话，传 `--auth review --action 只读`（合并闸门认动作 `只读`）。
- **按风险分档**：遵守 `AGENTS.md §4.3`（`--risk high|normal` 可调，含发布或付费的原单不降档）。
