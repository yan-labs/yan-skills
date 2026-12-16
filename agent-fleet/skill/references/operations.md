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
- 派单默认有人等：`fleet-go new` / `relaunch` 和普通 `fleet resume` 不带 `--no-wait` 时，后台一直等到终态，或出现还没答复的 ask 就返回（退出码 0，任务继续跑），并打印 `fleet say ... --ask` 和重挂命令。`fleet resume --handoff` 仍等到终态。自动换线和排队改道设 `FLEET_NO_WAKE_ON_ASK=1`，继续阻塞到新单结束，不把未答信号当成终态。单张派单用 Bash `run_in_background:true` 且不带 `--no-wait`。批量可以 `--no-wait`，但同一回复必须挂一条 `fleet wait --any <全部 runId>`（也要 `run_in_background:true`），每次返回后处理完，再重挂还没结束的。派到 Mini 的单，远端仍马上返回，本机约每 5 秒轮询，未答 ask 时返回；重挂命令以进程打印的那条为准（本机单是 `fleet wait --any <id>`，Mini 单同样认这条，也认 `fleet wait <id> --wake-on-ask`）。
- 已用 `fleet say --ask` 投递过的信号不再让 `fleet wait --any` 或这次默认等待立刻返回。这种信号在 `fleet asks --pending` 里标 `awaiting-resume`（已答复、等任务恢复）。不带 `--any` 的 `fleet wait <id>` 仍等到终态，ask 只打印、不提前返回。直接 `fleet code` 不加 `--wake-on-ask` 也仍等到终态。同一条未答信号被 `fleet wait --any` 报告过之后，不答复就重挂不会马上再返回。
- 15 分钟巡检不靠记性：本会话第一次允许执行的 `fleet-go new`（不含 `--dry-run`、`relaunch`，续行上的 `--dry-run` 也算）若会话记录里还没有名为 CronCreate、且参数含「【15 分钟巡检】」或 `7,22,37,52` 的那一行，PreToolUse hook `hooks/check-fleet-launch.py` 注入一次提醒。已提醒过或已有这条 CronCreate 则不再注入。hook 只提醒，不拦截前台、`nohup`、`setsid`、`disown` 或 `&`。Codex 周额度达到 95% 时，派 Terra/Sol/Luna 仍按原闸门以退出码 2 拦截。
- 外部等待（>2 分钟）：先完成独立事项，登记可查询对象、成功及失败终态、观察窗和醒后动作，再用 `fleet park --until <条件> --say "<醒后首动作>"`（长命令用 `fleet bg` / `fleet bg --ready-fd`，推已授权 PR 分支用 `fleet push-head owner/repo branch`），严禁自建 `sleep` 轮询。
  - 条件：`job:<id>` · `gh-run:<URL>@<40位SHA>` · `gh-pr:<URL>@<40位SHA>[#<检查名>]` · `deploy:{"repo":"...","sha":"...","jenkins":"..."|context/namespace/deployment/container/image}` · `reply` · `review`。
  - 等待 `reply` 时注明哪个活动任务会产生回复；无生产者时改查权威来源或报 `resource` 缺口。默认超时 2h，超时或固定运行取消都不是成功或失败证据，观察窗届满须先读一次真实终态，能换已授权入口就换，持续无新证据上报具体依赖。

## 换班、报告与复核
- 交接单机读强校验格式（`src/code-runner.mjs` / `src/verdict.mjs`）：五个完整标题 **`现状与证据`**、**`已定决策`**、**`坑与勿重做`**、**`剩余目标`**、**`下一步`**（每段写实质内容，不可缩写）；仅在确认无进行中外部写入时另起独立一行写 `安全点：无进行中的外部写入`。
- 换会话由 runtime 提示在回复里给交接；收到派单方「换班」要求时，把五标题交接单写到 `<报告去.md>.checkpoint.md`，在报告 `## 结论` 首行写 `巡检换班，快照在 <checkpoint路径>` 后结束本轮（不可写成普通「完成」）。
- 巡检 3 小时上限按扣除 park 挂起后的实际工作时间计算（`(now - startedAt) - waitMs - currentParkMs`，有效等待不催停；到期或停滞单人工停后按检查点换一家重派）。
- 报告自明性：先讲结论与影响再给证据，单名与 PR 号前用一句话说清任务或改动；`## 结论` 首行用判定词开头（`完成` / `部分完成` / `受阻` / `需裁定`；复核写 `可放行` / `不可放行`，后者注明必修项数、每条必修写影响 + 发生频率，罕见条件另列「记录不修」）；每阶段以具名验收凭据收尾，分别记录阶段完成、任务线完成、已登记等待与真实阻断，缺数据写未知并列已查入口、可独立完成项与恢复条件；收尾清 `/tmp/<单名>/`、本单进程与已合 worktree（未合写明释放条件）。
- 只读权限 vs 复核角色：`--auth review` / `readonly-web` 限制只读写入边界；`--review` / `--for <原单>` 声明复核角色，合并门禁要求 `--auth review --action 只读`。

## 换手顺位与运维工具
- 换手顺位：以 `~/.agent-fleet/README.md`「派单分工」与调遣令为准；默认 `agy` → `apily-neon --xhigh` → `claude`（或按调遣令指定）；402/额度尽/拒做不在原执行者重试，立即 `fleet-go relaunch <名> --to <下一顺位> --new-session` 并在报告记原因。
- 工具：`fleet archive-runs --restore` · `bin/fleet-{line,handoff}-check.mjs` · `fleet web start|say|close|list`（视频生成 Grok 用内置 `image_to_video` / `reference_to_video` 留空 model）。
