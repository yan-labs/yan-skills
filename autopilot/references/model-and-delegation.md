# 模型与委派约定

派单分工与执行纪律的唯一真源在 `~/.agents/AGENTS.md`、`~/.agent-fleet/README.md`「派单分工」与 `agent-fleet` Skill；本文件只留 autopilot 委派要点，不另抄路由表。

## Skill 与 brief

先查项目已有脚本、工具和专用 Skill，按阶段加载；缺 Skill 时直接用已有代码、标准工具或平台能力，不因此停工。任务模板见 [`phase-library.md`](phase-library.md)。

只在子任务真正独立、可清楚划分文件或资源且委派省总耗时时使用子 Agent。每个 brief 写清目标、输入、归属文件、禁区、验收标准与输出语言。读任务可并行；共享工作树保持单一写入负责人，提交、推送和发布串行落地。子 Agent 的完成声明须由主代理按实际结果复核。并发和归属细节见 [`concurrency-and-landing.md`](concurrency-and-landing.md)。

## 往哪派

- 编码、修复、文案、调研默认交 Apily Neon（`fleet-go new --to gemini --model apily-neon --xhigh`）；Codex（`--to gpt`）只派独立复核、复盘与方向判断，不派编程。
- 独立复核（新会话优先 Codex `--to gpt --auth review --action 只读`，没额度用 Claude 子代理或 Neon）、UI、Claude 子代理、媒体与回退顺位统一见 `~/.agent-fleet/README.md`「派单分工」与 `agent-fleet` Skill。
- 模型档位属运行时配置，不在 Skill 里写死具体版本，具体命令以 `agent-fleet` 当前文档为准。

## 失败换手与执行纪律

- 第三方模型失败、空结果、裸 tool-call 或 verdict 为 `suspect`/`fail` 时，网络抖动同档重试一次；其余按 `agent-fleet` 换手重派同一 brief 并记录原因，全部不可用时才停下。
- Claude subagent **不得再派 Claude subagent**；子步骤只分发给第三方模型或脚本。
- **不设轮数、上下文、时长或预算上限**，做到验收终态；用户明确给的上限始终有效，不自行抬高。
- 后台启动并等完成通知，不轮询；产出由派单方自行核验。使用项目 `executor-*` 子代理前核实其当前 frontmatter 与平台支持。
