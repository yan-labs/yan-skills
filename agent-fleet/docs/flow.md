# 一条业务线自动接单

只在 Mini 的主对话环境启动。默认关闭，原来的 new、batch、park 命令不变。每条线一个前台监听，关闭监听后不会自行重启。主对话把监听输出接到自己的消息通道。设置 FLEET_OWNER 为可接收消息的 Fleet 会话编号时，异常和超时还会尝试直接通知它。自动派出的单归 auto，避免每次交单都叫醒主对话。

```sh
bin/fleet-flow docs load /path/to/plan.json
bin/fleet-flow docs on --slots 2
bin/fleet-flow docs watch
```

计划是 JSON 数组。每项对应一次 new，正文直接写入 body。项目和写入范围用已准备好的工作树绝对路径。执行、首审、返修和二审分别使用原名及后缀 -check1、-fix、-check2，任务名在各线间也应唯一。

```json
[
  {"name":"fix-index","goal":"修复索引缺页","project":"/work/docs","writes":["/work/docs/index"],"body":"按原始目录核对遗漏，逐条验证。用户无法动手操作。","auth":"local","authorized":true},
  {"name":"read-index","goal":"只读核对生成结果","project":"/work/docs","auth":"review","authorized":true,"after":"fix-index"}
]
```

- after 等同线计划通过验收。until 支持带时区的 at: 时间、job: 后台编号、run: 完整运行编号，后两项只认成功。文件事件和单次到期计时触发重排。已有 park 继续由原执行器恢复。
- 默认只读复核，按既有选人顺位和风险档生成 brief。只读任务免复核，普通风险可填 exempt 为文案、简单配置、有测试的单点修复。首审未过用原执行渠道开新会话，二审仍未过停下。复核报告只作为待修问题，不能追加授权。
- authorized 必须是 true。auth 支持 local、local-commit、review、deploy-test、deploy-prod、paid。敏感动作还要有逐项批准，approval 填已批准的完整目标原文，写清对象和限额。部署另填 target。涉及外部动作的返修交主对话裁定。不得从历史任务推断授权。
- reply 可写成 `{"question":"先查哪一项","answer":"先查索引","reversible":true}`。执行阶段的 decision 原文完全匹配且不涉及敏感动作时，逾十分钟提醒一次并按预授权答复。其余只提醒。
- urgent 表示正在伤害用户，last 表示只差一步。同档优先解锁更多直接后续，再看是否只差一步和等待时长。等满两小时的任务先按登记顺序消化，防止长期排不上。slots 限制本线并发，机器容量仍由 Fleet 队列控制。文件冲突根据声明的写入范围判断。
- `bin/fleet-flow docs add '核对新增章节' --source fix-index` 登记发现，同一句话合并来源。已获授权加 --authorized。只有主对话预写、已授权且带 discovery 为 true 的同目标步骤能凭该标记启动。其余等主对话 load 同名完整步骤。可用 --name 指定计划名。
- `bin/fleet-flow docs priority read-index urgent` 可选 urgent、last、normal。list 按等待时间列清单，patrol 仅列可派满十分钟、等待满半小时、排队满两小时或写入互挡的任务。off 停止新派，不中断运行。再次 on 并保持 watch 即恢复。
- 状态在 ~/.agent-fleet/flow/plans.json。调度器在调用 new 前持锁登记唯一任务编号，崩溃或缺回执时保留登记，不自动重试。先核对实际派单记录。主对话处理异常后用新任务名编排剩余步骤。
