# 自动接单和换班

默认关闭。Mini 上的一个 `bin/fleet-flow serve` 进程负责所有开启的业务线。它用文件事件和单次到期计时调度。全部关闭时只监听计划变化。第二个服务进程拿不到锁便退出。单线 watch 仍可用于调试。

```sh
bin/fleet-flow docs load /path/to/plan.json --owner "$FLEET_OWNER"
bin/fleet-flow docs on --slots 2
fleet wait --owner "$FLEET_OWNER" --follow
```

load 省略 --owner 时沿用派单会话。经 SSH 登记时显式传入主对话会话号。换班用 `bin/fleet-flow docs transfer 新会话号`，整条线未读和后续通知一起转交。旧计划也可这样补归属。执行单归 auto。每个没有 after 的步骤及其所有后续算一件事，全部完成才通知一次。缺授权、要裁定、两轮未过或派单异常也进入同一个监听。通知随计划保存，重挂按现有监听回执去重。

## 常驻安装（仅在获准安装后执行）

Mini 上从已发布的 agent-fleet 目录执行。模板指向当前运行版本，需已包含 fleet-flow。独立服务避免同步派单阻塞每 15 秒运行一次的盯单和自救。

```sh
mkdir -p "$HOME/.agent-fleet/flow" "$HOME/Library/LaunchAgents"
plist="$HOME/Library/LaunchAgents/dev.agent-fleet.flow.plist"
sed "s|/ABSOLUTE/PATH/TO|$HOME|g" launchd/dev.agent-fleet.flow.plist > "$plist"
plutil -lint "$plist" && launchctl bootstrap "gui/$(id -u)" "$plist"
```

launchd 在登录时启动，进程退出后自动拉起。卸载用 `launchctl bootout "gui/$(id -u)" "$plist"` 后移走该模板副本。停派用 off。

## 计划

计划是 JSON 数组。每项对应一次 new，正文直接写入 body。项目和写入范围用绝对路径。写代码或部署时，省略 writes 或传空数组，只有 project 经 Git 核实为已准备好的独立工作树根目录才默认写入整棵树。该范围同时用于冲突检查和派单。主仓、共享目录和工作树子目录仍需显式列出 writes。执行、首审、返修和二审分别使用原名及后缀 -check1、-fix、-check2，任务名在各线间也应唯一。

```json
[
  {"name":"fix-index","goal":"修复索引缺页","project":"/work/docs","writes":["/work/docs/index"],"body":"按原始目录核对遗漏，逐条验证。用户无法动手操作。","auth":"local","authorized":true},
  {"name":"read-index","goal":"只读核对生成结果","project":"/work/docs","auth":"review","authorized":true,"after":"fix-index"}
]
```

- after 等同线计划通过验收。until 支持带时区的 at: 时间、job: 后台编号、run: 完整运行编号，后两项只认成功。文件事件和单次到期计时触发重排。已有 park 继续由原执行器恢复。
- 默认只读复核，按既有选人顺位和风险档生成 brief。只读任务免复核，普通风险可填 exempt 为文案、简单配置、有测试的单点修复。首审未过用原执行渠道开新会话，二审仍未过停下。复核报告只作为待修问题，不能追加授权。
- 优先读「## 结论」或「## 结论与判断」下的判定。没有标题时只读物理首行，识别可放行、不可放行、完成、部分完成、受阻、需裁定。正文引用、单写「通过」和含糊判定不能放行。运行回执也必须成功。
- authorized 必须是 true。auth 支持 local、local-commit、review、deploy-test、deploy-prod、paid。授权判断只看 auth、action、target 和 goal。正文只写执行细节和边界。local-commit 可在 action 写本地提交、推送功能分支和开 PR。敏感动作还要有逐项批准，approval 填已批准的完整目标原文，写清对象和限额。部署另填 target（也接受 deploy_target）。本单已明确指定 deploy-test 或 deploy-prod、动作「部署」（action 或 actions 单项）和部署目标时，可沿用这份授权，无需重复抄写 approval。缺动作时不能靠默认值获批。目标仍由 fleet-go 按项目登记核对。已有 approval 不匹配或另有删除、生产写入、付款等操作时不能沿用。涉及外部动作的返修交主对话裁定。不得从历史任务推断授权。
- reply 可写成 `{"question":"先查哪一项","answer":"先查索引","reversible":true}`。执行阶段的 decision 原文完全匹配且不涉及敏感动作时，逾十分钟按预授权答复。其余逾十分钟通知一次。
- urgent 表示正在伤害用户，last 表示只差一步。同档优先解锁更多直接后续，再看是否只差一步和等待时长。等满两小时的任务先按登记顺序消化，防止长期排不上。slots 限制本线并发，机器容量仍由 Fleet 队列控制。文件冲突根据声明的写入范围判断。
- 共用独占机器（如 `oversea-builder`）可填 `resource`（跨线同时只放一件，仅执行与返修阶段占用，只读复核不占）。只有真实时间约束才写最早时间（`until: "at:..."`）和最晚完成时间（`deadline`，带时区）；`minutes`（正数）写预计分钟数仅作参考，写不出就按既定优先级和先来先做。前一件结束或确认失败/停止后立即接下一件；误点顺延仍排得下时不通知，插进去会让同资源其他步骤错过 `deadline` 时自动让位并通知主对话一次，确实排不下时也只通知一次并写明被谁挡住。占用者失联（状态 `abnormal`/`unreachable`、运行中心跳超 90 秒、或回执缺失/丢失）不会自动视作已交还，须核到终态（`done`/`failed`/`blocked`/`stopped`）后才放行；缺回执且已核实机器空闲时可用 `bin/fleet-flow LINE release NAME` 释放（运行中任务拒绝释放）。限制：本版只排 `plans.json` 里的计划步骤，看不到计划外或人工直接占用机器的情况，也不猜测机器是否空闲。
- `bin/fleet-flow docs add '核对新增章节' --source fix-index` 登记发现，同一句话合并来源。已获授权加 --authorized。只有主对话预写、已授权且带 discovery 为 true 的同目标步骤能凭该标记启动。其余等主对话 load 同名完整步骤。可用 --name 指定计划名。
- `bin/fleet-flow docs priority read-index urgent` 可选 urgent、last、normal。list 按等待时间列清单，patrol 仅列可派满十分钟、等待满半小时、排队满两小时或写入互挡的任务。off 停止新派，不中断运行。再次 on 即恢复。
- 状态在 ~/.agent-fleet/flow/plans.json。调度器在调用 new 前持锁登记唯一任务编号，崩溃或缺回执时保留登记，不自动重试。先核对实际派单记录。主对话处理异常后用新任务名编排剩余步骤。

## 派单流程自查

默认关闭。只读试算用 `bin/fleet-improve audit --days 14`，可加 `--line` 和带时区的 `--end`。按结单时间逐日模拟，输出两周次数、最后七天次数、首次立项次数和证据。信号密集指同单至少五条挑战、资源或裁定请求。重复裁定只认同单同文。两者都不能证明用户收到了消息。缺历史业务线的单只参加全局试算。

从 Mini 本机的自动接活对照报告和自救模块重放，样本不随代码分发。报告表依次放运行尾号链、历史、改前和预期结果。自救按启动时间筛选，重建十秒检查和可核对的等待，缺日志与等待不明单独报数。未提前介入的次数用于比较效果。
```sh
bin/fleet-improve replay --manifest "$FLOW_REPORT" --rescue "$RESCUE_MODULE" --end "$WINDOW_END"
bin/fleet-improve size
```

在 Mini 的 `~/.agent-fleet/flow/improve.json` 按线启用，例如 `{"docs":{"enabled":true}}`。每日和巡检记账，巡检不派单。部分完成与失败冲突缺独立原因核对，密集信号缺实际唤醒回执，两类等进度通知改动安装后再看。权限、费用、用户定规和验收标准只提建议。同因用分支名中的 `improve-原因-` 或标题中的原因全名识别，静默超时也认自救改动。开着或已合入未安装的记为等安装。

开启接活后，有两个空位且无业务待办才派修。程序从 origin/main 建独立工作树，固定证据、基线和验收要求。修复人交回可传仓库路径和单号的测试与本地提交。另一个只读会话亲跑旧版和新版、核对失败原因，再重放 Mini 本机 fleet-auto-flow-r2-2.md 中的 40 件。程序按任务书核对双方回执和提交，不代替复核判断。规则字数或条数增加须写理由。

结果见本机 plans.json 的 improve。默认等主对话合入和安装。allowLowRisk 只标记文档候选。安装内容一致后按一天、七天回看，七日未改善换做法一次。连续三十天无同类记录列入待删核查，也可能是修复有效。

## 交班排期检查

在交班文件里写下待办和前置单。项目根目录的 `.agent-fleet/project.json` 可登记 `"scheduleAnchor": "handoff.md"`，相对路径从项目根目录算。临时指定时依次优先用 `--anchor 文件`、`FLEET_ANCHOR`、项目登记。跨机监听时文件应在执行单所在机器可读。

```md
## 排期表
|事项|还缺什么|谁在补|排到几点|因为什么|什么情况作废|占哪台机器|
|---|---|---|---|---|---|---|
|网页重发|预发和独审|stage-web,review-web|22:30|发布机忙|观察结束释放机器|国内正式|
|主接口观察|看满观察期|observe-api||||运行中：国内正式|
|长连接更新|||固定 02:30|重启会断开协作连接|支持无损切换|国内正式|
```

从项目根目录运行 `fleet-line-check.mjs --schedule` 只查排期。常规 `--line 线名 --anchor 文件` 在末尾附检查结果。没有排期表时保持静默。单名用逗号分隔，同名取最近一次。机器名加「运行中：」并有运行单才计为占用。固定窗口仍需写原因和作废条件。

`fleet wait` 收到终态时把依赖该单的事项附在提示末尾，保留原有标准输出。条件齐只指表里的前置单通过，仍需主对话核对授权、实际占用和作废条件。程序不改表、不派单。
