# OpenAI API 入口与适配层

## 入口与额度

仅用户显式点名时使用（现行分工见 `~/.agent-fleet/README.md`「派单分工」）：`fleet-go new <名> --to openai --auth local --goal "任务" --body task.md`，或底层 `fleet openai task.md`，默认官方 `sol`（`openai-gpt-sol`），不开 fast。`--to gpt` / `fleet gpt` 走 Codex（默认最新 Astra `high`，只派独立复核、复盘与方向判断），额度换手见[换手顺位](fallback-chains.md)。

- 凭据变量 `OPENAI_CREDIT_API_KEY` 只放 agent-fleet 目录的 `.env`（0600），不写进 brief、命令或报告。
- 先在 ChatGPT/API Billing 激活并关联正确的 API 组织，Key 必须属于该组织；普通 API 调用成功不等于赠送额度已到账。
- 赠送额度先用，耗尽后若有已购余额仍可能继续扣费，不能承诺“只用赠送额度”。到账、到期和实扣以平台的 Credit grants 和 Usage 为准；不自动充值、不改套餐。[官方说明](https://help.openai.com/zh-hans-cn/articles/20001626-api-credits-benefit-for-eligible-chatgpt-subscriptions)。
- 这个入口复用 Claude Agent SDK 的本地工具、会话、收件箱、resume 与报告；由 OpenAI 官方 Responses API 提供模型调用。

## 适配层

`src/openai-bridge.mjs` 把 Anthropic 消息、工具和调用 ID 映射到 Responses API，再将响应、停止原因与用量转为 SDK 需要的 JSON 或 SSE。每次运行使用独立 loopback 随机端口与本地 token，官方 key 由父进程持有。

当前先取完整上游响应再转 SSE。未支持的工具及参数会明确报错。排查协议映射、工具循环和清理时运行 `node test/openai-bridge-test.mjs`。

独占槽位的 OpenAI 任务在 `fleet park --until <条件> --say <醒后动作>` 成功后，应结束当前模型回合，简记已完成和勿重做的事项。执行器在回合结束后关闭 SDK 查询，再释放槽位；停靠期间不保留空闲 SDK 子进程，不发模型请求。条件终态、超时或插话触发后，先重新取得槽位并消费 yield，再按原会话 ID 载入历史、送入醒后动作。若 SDK 明确报原会话不存在且尚未发模型请求，只用原 brief、停靠检查点和醒后动作启动一次新会话；不重试已开始执行的醒后回合或上游错误。要跨停靠运行的命令用 `fleet bg`，不要依赖 SDK 子进程存活。

同一条件连续两次超时会进入 `blocked`，不再自动重试。对于本次运行写出的、仍有可续做事项的「部分完成」报告，未登记 park 时最多补一轮提醒，不猜测外部条件。回归测试：`node --test test/openai-park-test.mjs`（本机假上游，不消耗额度）。
