# 执行者与选人

按 `~/.agent-fleet/README.md`「派单分工」选执行者。

用 `fleet-go order show` 查可用性；点名「停用」通道按 `src/executor-caps.json` 改派（`--override-order` 与桌面版除外）。网关见 `models.config.json`，上限见 `src/executor-caps.json`（`FLEET_<执行者>_MAX_INFLIGHT`），凭据见[操作细则](operations.md#凭据探测与安全边界)。

## 省略执行者参数时

`fleet-go new` 省略 `--to` 时由 `src/routing.py` 按场景和调遣令选人；`fleet code` 默认走 `agy`，没额度改走 `apily-neon --xhigh`。

## 通道与参数速查

| 执行者 | 通道与派法 | 上限与额度池 | 注意事项 |
|---|---|---|---|
| Apily Neon | `--to gemini --model apily-neon --xhigh` | `FLEET_NEON_MAX_INFLIGHT`；`apily` | 超限按擅长→负载改派，台账记「X 超限改派到 Y（原因：擅长/负载）」 |
| 阿里云百炼（bailian） | `--to gemini --model bailian-qwen4-max` 或 `--model bailian-deepseek-flash` | 无独立上限；调遣令通道 `bailian`；密钥 `BAILIAN_API_KEY` | 只点名，不进自动顺位与改派候选；两个模型默认推理 `max`（显式 `--low`/`--high`/`--xhigh` 可覆盖，`--max` 仅 GPT 可用）；`bailian-qwen4-max` 重推理与编码，`bailian-deepseek-flash` 速度快，适合批量调研；调遣令可 `order set bailian 停用|省着用` 作标记，`fleet-go order show` 与 `fleet team` 可见 |
| Gemini（`agy`） | `--to gemini`（点名 `agy-carbon`/`agy-neon`） | `FLEET_AGY_MAX_INFLIGHT`；`gemini-sub` | 默认 `xhigh`（`agy-carbon` 默认 `medium`），空闲超时 `FLEET_AGY_IDLE_TIMEOUT_S` |
| Claude via `agy` | `--to gemini --model agy-sonnet`/`agy-opus` | 共用 `agy` 上限；`agy-claude` 池 | 默认 `high`（`--low`→`low`）；第三方池满不影响 `agy` Gemini 路由 |
| Claude | MacBook 子代理或 `--to claude --tier <档>` | 订阅 / API | 子代理命令在 Mini 执行；UI 仅提示不改派 |
| Codex / OpenAI | `--to gpt` / `--to openai` | `FLEET_CODEX_MAX_INFLIGHT`（各档合算） | [Codex 档位](codex-coding.md) · [OpenAI API](openai-bridge.md) |
| Grok / JEV | `--to grok` / `--to jev` | `FLEET_GROK_MAX_INFLIGHT`；订阅 / API | [Grok CLI](grok-cli.md) · [JEV](judge.md) |

## Gemini 桌面版（仅 Mini）

独立额度、单对话串行（见 `src/executor-caps.json`）。示例：`fleet-go new read-doc --to gemini-app --model carbon --auth review --action 只读 --goal "概括说明" --body brief.md`。Mini 仅选已关联的 `~/PROJECT/kcsx/macmini`（须写仓路径）：关联目录只读直读，目录外临时检出回收；改动建 `.gemini-worktrees/<仓>/<单名>`，合并后 `fleet-go worktree prune <单名>`。需中文 Gemini.app 与 GeminiDock（辅助功能），不支持思考档位；`order set gemini-app 停用|正常` 独立开关，不参与自动选人或改道。运行中 `fleet say` 插话，结束核删对话并回读侧栏，重派加 `--new-session`。

## 选复审者

`fleet-go new <复审名> --for <原名>` 自动附原单路径、候选 SHA、风险档与复核原则（见[独立复核](dispatch-discipline.md#独立复核)）：
- **只读**：新会话传 `--auth review --action 只读`（合并闸门认 `只读`）。
- **分档**：遵守 `AGENTS.md §4.3`（`--risk high|normal` 可调，发布/付费原单不降档）。
