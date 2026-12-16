# 执行与运维细则

## 执行共识与许愿目标
- 六条工程共识：追到根因再修不贴症状补丁；不默认 brief 问题定义正确，发现把手段当目标或更值得解的问题在结论写「问题定义疑点：…」；普通歧义先查仓库、文档和历史取合理默认值并记入报告；推演二三阶影响并在报告写一行；参考 2–3 个成熟实现；下结论前站在最强反对者角度自证一轮。
- 方案与规划单：先列要对齐的点（各附默认答案），再给 3 版方案、写清取舍并推荐一版。
- 许愿高目标：默认投入、效果、体验、功能不变，回报 10–100 倍（默认 100 倍，正文给数字照用）；先实测当前基线，交付逐条报前后实测数字和量法；未达标继续换路直到达标，受授权或客观上限挡住时写部分完成或需裁定并给缺口与推荐做法；不扩授权、不造假数字、不删测试；明确的安全拒绝或权限缺口保持有效，不以续做或换棒绕过。

## 安全动作与用户前提
- 用户无法动手（`~/.agents/AGENTS.md §〇`）：回复与报告不写让用户点、登录、复制、填表、跑命令或确认页面的话；缺登录或登录过期先用 check/ensure 脚本加密码管理器自动处理，做不到写明卡在哪，写成「交回派单方修脚本：哪个脚本、卡在哪一步」。
- 硬边界：任何密钥、token、私钥绝不进报告、日志、对话或提交（读配置用 `safe-grep` 或 `命令 2>&1 | redact`）；不动他人改动、不杀他人进程；共享工作树改前核对 `git status`；临时文件只放 `/tmp/<单名>/`，收尾清理目录与本单进程；禁 `pkill`/`killall` 按模式批量杀进程（BSD 选项会变额外模式），先 `pgrep -fl` 列出核对再 `kill <PID>`。

## 等待、信号与三档自主权
- 自主权：① 局部可逆优化直接做并在报告记一句；② 方向硬伤或高风险隐患立即暂停风险动作，发 `fleet signal --kind challenge "隐患+证据+替代方案"` 并 `fleet park --until reply`；③ 授权或资源缺口发 `fleet signal --kind decision|resource "<说明>"`，只冻缺口步、其余照做。
- 单张 `fleet-go new`、`relaunch` 和普通 `fleet resume` 默认监听到未答提问或执行终态。`fleet-go new --batch <manifest.json>` 接受 JSON 参数数组，按 `--after` 推进依赖，整批共用一个监听。Bash 用 `run_in_background:true`。显式 `--no-wait` 派单后，同一轮挂 `fleet wait --owner <会话> --follow` 或 `fleet wait --line <业务线>`。任一事件使监听返回，同次扫描的事件一起列出。逐条处置，再按输出重挂，后续新单自动纳入。
- `fleet say <运行编号> "答复" --ask <提问编号>` 投递答复。终态单的提问随报告验收，原提问留档。已有答复但仍需消除待办时，用 `fleet asks close <运行编号> <提问编号> --reason "原因"` 留处置记录。`fleet archive-runs --run <完整运行编号>` 只移动指定终态运行的文件，回执含可恢复清单。
- 新派单用 `--line` 或 `FLEET_LINE` 登记业务线，归属优先取 Fleet 父单或当前应用会话，普通终端可用 `FLEET_OWNER` 登记自己的会话。旧单从派单元数据、明确标注的 brief、派单命令和有业务线目录的报告路径回查。可用 `fleet asks --backfill-lines` 持久化有证据的旧业务线。无归属的旧单经核实后用 `fleet claim <编号...>` 认领，或用 `fleet claim --unknown --line <业务线>` 批量认领。
- Claude Code 本地插件 `fleet-dispatch` 从 agent-fleet 包目录加载。交互会话自动开 Monitor，逐条接收提问和终态通知。Bash 派单、答复及会话准备结束时，钩子检查监听并给出可执行的后台命令。用 `fleet watch ack <事件编号> --session <会话>` 确认。Fleet 托管会话还可收到紧急消息，离线通知保留在邮箱。参见 [Claude Code 钩子](https://code.claude.com/docs/en/hooks) 和 [插件 Monitor](https://code.claude.com/docs/en/plugins/manifest-reference#monitors)。
- `fleet wait <编号>` 默认等执行终态，旧的 `--any` 仍可用。`fleet resume --handoff` 及自动改道设置 `FLEET_NO_WAKE_ON_ASK=1` 时等执行终态，让批量依赖在前置执行真正结束之后放行。
- 外部等待（>2 分钟）：先完成独立事项，登记可查询对象、成功及失败终态、观察窗和醒后动作，再用 `fleet park --until <条件> --say "<醒后首动作>"`（长命令用 `fleet bg` / `fleet bg --ready-fd`，推已授权 PR 分支用 `fleet push-head owner/repo branch`），严禁自建 `sleep` 轮询。
  - 条件：`job:<id>` · `gh-run:<URL>@<40位SHA>` · `gh-pr:<URL>@<40位SHA>[#<检查名>]` · `deploy:{"repo":"...","sha":"...","jenkins":"..."|context/namespace/deployment/container/image}` · `reply` · `review`。
  - 等待 `reply` 时注明哪个活动任务会产生回复；无生产者时改查权威来源或报 `resource` 缺口。默认超时 2h，超时或固定运行取消都不是成功或失败证据，观察窗届满须先读一次真实终态，能换已授权入口就换，持续无新证据上报具体依赖。

## 15 分钟巡检

每次派单会话保留一条 15 分钟巡检。派单钩子在首次 `fleet-go new` 时提醒登记。每轮固定两步，缺一步即未完成。

1. **清点派单。** 先跑 `fleet ls`，查看全部会话、全部执行者的归属、执行与处置状态、未答提问、待验收和陈旧任务。MacBook 可连 Mini 时汇总两台机器。`fleet ls --owner <会话>` 聚焦归属，追加 `--disposition awaiting-reply` 或 `--disposition awaiting-acceptance` 可单看一类待办。用 `fleet asks --pending --line <业务线> --older-than 15m` 核本线超时提问。总表把超过 15 分钟的待回复、待验收排前，超过 3 小时标记。`fleet-go status` 显示本线未答数和最久挂起时间。
   - 自己名下的待回复、待验收在本轮处置。执行结束进入待验收并继续计时。验收后用 `fleet close <编号> --accepted`，或以 `--archived "原因"`、`--superseded-by <新编号>` 记下处置，结束计时。本会话派发的 `--rework-of` 替代单也会登记替代关系。
   - 他人待回复或待验收超过 30 分钟，用 `fleet wake --owner <归属会话>` 唤醒。满 10 分钟后，原会话已结束，或 30 分钟无心跳且没有回执时，用 `fleet claim <编号> --takeover "原因"` 接手。使用完整编号，MacBook 的本机旧单可加 `--local`。接手留存原归属、时间和原因，并发只允许一人成功。沿用原 brief 的目标和授权，推进到结单。
2. **复盘对话。** 从上次完成巡检记下的消息位置起，按顺序逐条回看本会话的用户消息，连发消息逐条核对。给每条消息找答复、派单回执或交班文件中的具体条目。补处理遗漏，再核查更早承诺和待办是否仍有人推进。委派巡检时，由主会话复盘，或在授权范围内提供有起止位置的消息和承诺清单给巡检者。拿不到完整记录就注明缺口，标巡检未完成。

巡检输出两行。`派单清点｜待回复 <N> / 待验收 <N> / 已处置或唤醒 <N>`。`对话复盘｜用户消息 <N> 条，已处理 <A> / 补处理 <B> / 未完成 <C>｜旧承诺与待办补处理 <D> 项｜核到 <消息位置>`。同一消息只计入一类，`A + B + C = N`。需要继续的事项记录责任归属和下一动作。无消息也记 0，补完本轮才更新巡检位置。

## 换班、报告与复核
- 交接单机读强校验格式（`src/code-runner.mjs` / `src/verdict.mjs`）：五个完整标题 **`现状与证据`**、**`已定决策`**、**`坑与勿重做`**、**`剩余目标`**、**`下一步`**（每段写实质内容，不可缩写）；仅在确认无进行中外部写入时另起独立一行写 `安全点：无进行中的外部写入`。
- 换会话由 runtime 提示在回复里给交接；收到派单方「换班」要求时，把五标题交接单写到 `<报告去.md>.checkpoint.md`，在报告 `## 结论` 首行写 `巡检换班，快照在 <checkpoint路径>` 后结束本轮（不可写成普通「完成」）。
- 巡检 3 小时上限按扣除 park 挂起后的实际工作时间计算（`(now - startedAt) - waitMs - currentParkMs`，有效等待不催停；到期或停滞单人工停后按检查点换一家重派）。
- 报告自明性：先讲结论与影响再给证据，单名与 PR 号前用一句话说清任务或改动；`## 结论` 首行用判定词开头（`完成` / `部分完成` / `受阻` / `需裁定`；复核写 `可放行` / `不可放行`，后者注明必修项数、每条必修写影响 + 发生频率，罕见条件另列「记录不修」）；每阶段以具名验收凭据收尾，分别记录阶段完成、任务线完成、已登记等待与真实阻断，缺数据写未知并列已查入口、可独立完成项与恢复条件；收尾清 `/tmp/<单名>/`、本单进程与已合 worktree（未合写明释放条件）。
- 只读权限 vs 复核角色：`--auth review` / `readonly-web` 限制只读写入边界；`--review` / `--for <原单>` 声明复核角色，合并门禁要求 `--auth review --action 只读`。

## 换手顺位与运维工具
- 换手顺位：以 `~/.agent-fleet/README.md`「派单分工」与调遣令为准；默认 `agy` → `apily-neon --xhigh` → `claude`（或按调遣令指定）；402/额度尽/拒做不在原执行者重试，立即 `fleet-go relaunch <名> --to <下一顺位> --new-session` 并在报告记原因。
- 工具：`fleet archive-runs --restore` · `bin/fleet-{line,handoff}-check.mjs` · `fleet web start|say|close|list`（视频生成 Grok 用内置 `image_to_video` / `reference_to_video` 留空 model）。
