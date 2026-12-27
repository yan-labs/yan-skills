# Mini 离线替班

默认关闭。Mini 的现有 fleet-watch 启动时没有找到监听目录下的 standby.json，就不加载替班检查。没有新增服务。需要支持 node:sqlite 的 Node 版本，开发验证使用 Node 26。启用前先升级 Mini 和派单客户端，确认所有任务都能从 brief 元数据找到同一个项目绝对路径。没有归属的历史任务要先补齐，旧版直接调用底层脚本不在保障范围内。

## 谁在指挥

每个项目在 Mini 持有一个 SQLite 文件。接班、交还、命令准入、外部回执登记共用同一个写锁。模型思考期间不占锁。已进入执行区的动作结束才可交还，等待中的旧模型结果随交还作废。交还不会撤销已派出的任务。

主对话通过 `fleet standby status 项目路径` 看当前指挥、近期记录和 FLEET_EPOCH。客户端在当前项目会话保留这次取得的届次，后续命令通过同名环境变量携带。禁止把届次写入全局环境，禁止失败后自动刷新重试。预告用 `fleet standby away 项目路径`。回来先看 status，再用看到的替班届次执行 `fleet standby back 项目路径`，后续用返回的新届次。预告离线只接受显式交还。自动接班遇到主会话恢复监听或活动，自动撤销替班，回来的主对话也须先读新届次。旧客户端、旧届次及过期命令均拒绝。

沿用 15 秒监听周期。有效监听或会话活动延后接班。无活动满 3 分钟后若有未答异议、资源或决策请求就接班，无急问满 15 分钟接班。已有席位事件或巡检到期才启动短会话。每次请求 Carbon，失败或格式不对改用 Codex，各限 60 秒。均失败只记录，3 分钟后再查。短会话 150 秒失效，未交付的结果不可再用。模型返回只作提议，实际动作以程序回执为准，投递和执行者读到是两件事。

## 启用前由派单方准备

监听目录默认是 Mini 的 ~/.agent-fleet/watch。standby.json 为数组，一个项目只登记一次。以下为关闭示例，路径均为 Mini 上的绝对路径。owner 须与派单总表的属主一致，seat 须与 mailbox 的运行席位一致。主会话换身份时同步更新。切换配置前先交还并核清在途动作。

```json
[{
  "enabled": false,
  "project": "/example/project",
  "owner": "example-owner",
  "seat": "example-seat",
  "rules": ["/example/global-rules.md", "/example/project/AGENTS.md", "/example/decisions.md"],
  "handoff": "/example/handoff.md",
  "patrol": "/example/patrol.md",
  "summary": "/example/away.md",
  "actions": [],
  "templates": []
}]
```

未预先授权时，替班只能发固定的限制性答复，注明规则或交班文件名和行号。引文只进「你不在时」小结。漏答或引文不符时回复「保持现状，请补证据。」。每条固定答复都注明已授权的紧急止损照常执行。其他答复在 actions 中预先写明 type 为 reply、id 为提问编号、text 为完整答复。停单和验收分别用 stop 和 accept，id 为完整运行编号。每个动作和对象只执行一次。派单另用 templates。本人操作、未批准且不可逆的事、直接合并和发布都等主对话。生产任务还须走项目原有审批、独立复核和发布检查。模型不接收任意命令执行权。

每个派单模板含唯一 name、description、正文文件路径 body、固定的 fleet-go 参数数组 args 和非空 checks。正文、项目、运行位置由程序传入，args 不再提供这些参数。每一项检查由交班文件中的原文 rule 和独立核实程序写入的 JSON 文件路径 receipt 组成。由项目维护者把全部适用前置和禁止项纳入模板，不能让模型自己选。没有模板或独立证据时不派单。

核实程序读取当前交班文件，核对实际状态后写入 template、rule、handoff（交班文件完整字节的 SHA-256 小写十六进制）、verifiedAt 和 expiresAt（带时区时间）、passed（布尔值）和 evidence（脱敏核实结果）。模型须在每条派单动作内按顺序带全 rule 与 evidence。程序在登记和最终准入时逐条比对，交班有追加也须更新核实记录。条件和证据写入派单正文，执行前仍须复验。一次性模板已登记后不自动重发，回执不明先查任务总表。

## 应用功能差异

| 主对话能力 | Mini 替班 |
| --- | --- |
| Claude 会话定时 | 现有监听、巡检和任务唤醒。应用内定时修改等主对话 |
| Claude 子会话 | 已授权的 Fleet 派单模板。原应用专属子会话等主对话 |
| 私密网页发布 | 追加本地小结，等主对话发布 |
| 本人确认、付款、验证码 | 记录待办，不代为确认 |

隔离验证使用 test/standby-test.mjs、test/standby-watch-test.py 和 test/standby-revision-test.py。上线前另做同版本双机传递届次、真实模型只读能力、项目证据源和实际资源开销验证。
