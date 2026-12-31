# 发布班车演练

只读标准输入，每行一份最新快照。唯一写入是指定的 SQLite 演练库。没有网络、脚本执行、自动合并或真实发布入口。只有项目配置明确写了 `"mode":"rehearsal"` 才运行。首次试跑用新库，重启用原库。

在 agent-fleet 目录运行 `python3 -B test/release-train-test.py`。命令行入口为 `python3 -B src/release_train.py 项目.json 演练.db < 快照.jsonl`。项目文件示例

```json
{"name":"demo","mode":"rehearsal","lanes":{"web/production":{"environment":"production","branch":"main","pipeline":"fake","build":2,"stage":3,"observe":15}}}
```

快照示例（每行独立，时间从演练开始计，单位为分钟）

```jsonl
{"lane":"web/production","seq":1,"now":0,"branch":"main","head":"B","base":"A","complete":true,"ancestor":true,"changes":[{"owner":"小林","id":"42","green":true,"merged":true,"db":false,"risk":"normal","ready":0}]}
{"lane":"web/production","seq":2,"now":5,"branch":"main","head":"B","base":"A","complete":true,"ancestor":true,"changes":[{"owner":"小林","id":"42","green":true,"merged":true,"db":false,"risk":"normal","ready":0}],"built":"B","verified":"B","approved":"B"}
{"lane":"web/production","seq":3,"now":20,"branch":"main","head":"B","base":"B","complete":true,"ancestor":true,"changes":[],"health":{"head":"B","smoke":true,"stable":true}}
```

## 与 fleet-flow 自动接单的边界

接单器继续管理任务和复核。其 flow 通知只用于唤醒未来的快照提供方，不能证明已合并或检查通过。本模块不订阅通知、不派单。提供方在分支、检查、健康变化和到期时重新取快照，调用 `tick(path, project, event)`。每个项目的 lane 必须唯一对应一个服务和一个目标环境（test 或 production），产品线也要写进服务名。生产的 stage 是同班只读预发，时间由输入推进。pipeline 仅登记团队入口名称。

- seq 每道递增，重启不归零。共用同一数据库，事务串行记录各道独立进度。history 保留已提交的事件，可核对提交后输出前中断的结果。没有输入就不会自行推进。
- 首帧 base 为当前版本，以后跟随模拟上线和退回更新。head 是刚查到的远端环境头。ancestor 表示确认 base 是 head 的祖先。complete 表示 changes 覆盖两者间全部有效改动，含同事提交，顺序和标识稳定。检查、合并及合规证据须由上游核实。演练信任快照，不读 Git。
- db 为真或 risk 属于 migration、billing、delete、login、high 都要独发。其他普通改动填 normal。混在同一头就等上游通过合规 PR 分离，不能在本地挑提交。观察期间可准备下一头，头变化重新准备。built 表示构建检查通过的头，生产另需 verified 预发只读通过和 approved 负责人批准，均绑定同一头。
- health 绑定观察中的版本。smoke 为假或 ongoingHarm 为真先模拟流水线重发上一版。一般告警须 sameWindow 为真、newRate 高于 oldRate 且 attributed 确认归因。bad 只标记已归因的改动编号。其余改动等新的合规头再发。未知责任时等待 investigated 指明已查完的退回版本。修复后用新改动编号。只有自测 smoke 和稳定结论 stable 都通过才结束观察。实际流水线的耗时、失败重试和共享构建机容量未建模。
