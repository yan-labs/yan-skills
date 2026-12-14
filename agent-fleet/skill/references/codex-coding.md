# Codex 执行器与 review

## 适用范围与档位

按 `~/.agent-fleet/README.md`「派单分工」，Codex（`--to gpt`）省着用，**只派独立复核、复盘与方向判断，不派编程**（编码、修复、文案、调研默认交 Apily Neon）。派复核用 `fleet-go new <名> --for <原单名> --to gpt --auth review --action 只读`，底层为 `fleet code`（`--cwd` 指定仓库，`--review` 走 brief 只读约定）。默认使用缓存最新 Astra（`high`），缓存不可用时用 `gpt-6.3-astra`；`--terra` 默认 `xhigh`，`--sol` 默认 `high`，可用 `--low`/`--high`/`--xhigh` 或 `FLEET_CODEX_EFFORT` 覆盖，fast 默认关。不可用时按[换手顺位](fallback-chains.md)换手。

## 插话、续跑与阶段接力

- **后端模式**：优先独立 `codex app-server`（仅用 stdio，`--say` 走 `turn/steer`），启动/握手失败或 steer 被拒时退回 `codex exec` / `exec resume`（`FLEET_CODEX_BACKEND=exec` 可直走 exec）。`--review` 均用 `danger-full-access`，项目只读靠 brief 约定。
- **插话与续跑**：在途用 `fleet say` 或 `fleet-go amend --say`；中断用 `fleet resume` 接原 `threadId`/`sessionId`。插话不能撤销已落盘写入，结束后仍核验产物；旧工具存活不明时拒绝并发续跑，提示改用 `amend --restart`。
- **计划与交接**：预计超 2 小时可 `fleet plan --file <文件>`；阶段边界用 `fleet handoff --next <首动作> --file <五项交接单>` 自动开新 thread 接力。只有真实授权/必需输入缺口才停下求助，排队/流水线走 `fleet park`。`fleet wait` 一直等到真终态（`ask` 会打印答复命令并继续等，不退出）。
- **归档与补扫**：任务结束后自动归档 app-server 线程；后台补扫已结束且闲置 ≥10 分钟的 `originator=agent_fleet` 线程（`FLEET_NO_ARCHIVE_SWEEP=1` 关闭，预览用 `node bin/fleet-archive-sweep.mjs --dry-run`）。

## 额外 review

风险分档按 `AGENTS.md §4.3`，派法见[独立复核](dispatch-discipline.md#独立复核)。发现真问题修完重跑受影响检查即可。

## 可直接使用的 review 提示词

```text
你是独立 reviewer，自己完成本次范围内的只读审查，项目文件保持原样。允许联网、运行测试和脚本，只在自己的 mktemp -d 临时目录建删文件；只读是 brief 约定，不是工具或沙箱限制。
目标：判断本次任务的最终产物是否满足需求，有没有需要修复的实际问题。
允许读取：<精确文件/最终 diff/测试记录>。
上下文与边界：<真实用户、部署方式、数据来源、已存在的权限防护>。

只报告高置信且可达的问题：具体输入或正常操作/合理的滥用路径，如何经过现有代码触发，造成什么实际影响，文件与行号或产物证据，最小修复办法。
优先正确性、数据完整性、真实权限边界和用户流程。安全问题必须说明信任边界与触发条件；从攻击者当前真实权限出发验证完整路径，按现有防护核对可达性；管理员权限或运行环境控制须有已取得的证据，尚未取得的权限不能当作新漏洞的起点。
概率仅采用可核实证据。低频但可达且会导致重大泄露、越权或数据丢失的问题仍要报告。
阻断问题须有实际证据、可达路径和当前影响；猜测、纯防御加固、风格偏好、未来扩展、连锁假设、额外架构或安全系统留在本次审查范围之外。
最多三条关键问题，每条最多三行：严重程度；位置+触发条件+影响；最小修复。超过三条时仍明确剩余真实问题数量和是否需要后续查看，保证所有阻断问题均有记录。
实际问题为零时只回复“通过：未发现需要修复的实际问题。”。
```
