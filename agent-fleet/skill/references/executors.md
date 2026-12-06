# 执行者与选人

骨架是三段：前端交给最会读意图、敢放卫星的模型，中间用便宜模型，后端用高级模型挤水分并给指导。目标在前端定准，token 花在最能改变结果的两处。

```
用户一句话
  → 前端：理解意图、许愿提炼、写 brief      Neon → Fable（都不可用：主会话自己做，不派 GPT）
  → 体检：fleet-go new --dry-run             缺入口、动作不合法、许愿空泛等直接拦下
  → 中间：执行                               默认 Terra；复杂或更重要 Sol；Gemini 类走 agy
  → 后端：复审加指导                         Fable → Neon → Astra 里和 maker 不同的那个，尽量避开前端提炼者
  → 不放行：按指导返修；同一块被挑两轮就简化或砍掉，不再打补丁；两轮还不过，第一梯队直接出修复方案
巡检全程由便宜档盯（Gemini agy → Sol），要裁定的才升级
```

谁此刻可用以调遣令为准（`fleet-go order show`），路由以 `models.config.json` 为准；顺位里不可用的自动跳到下一个。Neon 走 Kollab 网关，在调遣令里归 `gemini` 这条通道，和 agy 订阅的 `gemini-sub` 各管各的：一条停用不影响另一条。本页只写顺位和判断，不记录易变的状态。

## 能力表

| 执行者 | 通道与派法 | 成本来源 | 长处 | 短板与常见故障 |
|---|---|---|---|---|
| Fable | MacBook 上 `executor-fable` 子代理（Claude 订阅）；Mini 上 `--to claude --tier fable`（月度 API 额度） | 订阅额度 / API 月度额度 | 读意图、提炼、架构判断、复审给指导、写 Skill 与规则 | 额度最贵。Mini 的 API 余额不足时请求被拒；订阅额度会被调遣令停用。子代理不经 fleet-go，要应用内工具时才必须用它 |
| Opus / Sonnet / Haiku | 同上，`--tier opus\|sonnet\|haiku` 或 `executor-*` | 同上 | Opus 深度判断与复杂编程；Sonnet 视觉设计与 UI；Haiku 杂活与核对 | 与 Fable 共用额度，故障相同 |
| Gemini Neon | 只走 Kollab 中转，路由 `kollab-gateway-neon` | Kollab 积分 | 乐观、主动探索：读懂意图、找方向、出原型、量出提升倍数；难判断的活。前端第一顺位、第一梯队第二顺位。思考档默认 high，深活显式加 `--xhigh` | 架构和方案的定夺不让它单独拍板（见下）；`fleet-go new --to gemini --model kollab-gateway-neon`，省略 `--to` 的前端单、复审单按顺位自动选到它 |
| Gemini（agy） | `--to gemini`（`agy` 订阅 CLI，并发 1） | 订阅 | 文案、翻译、调研、UI、巡检、普通单抽查 | 个人额度约 5 小时一个窗口，用完报 429 |
| GPT Terra | `--to gpt`（默认档） | Codex 订阅 | 便宜，边界清楚的普通执行 | 容易做一段就写「下一步」交差；目标含糊时返工多。不当复审者 |
| GPT Sol | `--to gpt --sol` | Codex 订阅 | 复杂后端、重要执行、普通单抽查复审、巡检 | 偶尔空转（零工具、无进展）；额度紧时调遣令会设为省着用 |
| GPT Astra | `--to gpt --astra` | Codex 订阅 | 落地类的方案评审与裁决：挤数字里的水分、查过度 hack、拆原子 PR、做消融；第一梯队第三顺位 | 偏防御，容易把许愿读成字面硬指标或先论证做不到，所以不做意图提炼；偶尔拒做 |
| Grok | `--to grok`，媒体加 `--make image\|video` | Grok Build 订阅 | 图片、视频、X 与社媒调研 | 余额用完报 402 |
| JEV | `--to jev`（`fleet judge`） | API | 结构化的是非与选择判断 | 不生成自由文本 |
| OpenAI API | `--to openai` | API 月度额度 | Codex 额度不足时的同厂替补 | 无订阅通道的会话续跑能力 |
| DeepSeek、Kimi、其他 `kollab-gateway-*` | `fleet run --model <名>` | 各自 API / Kollab 积分 | 批量机械任务 | 只在显式指定时使用，不进自动顺位 |

写 Skill 与规则交 Claude。Gemini 类任务的顺位是 `agy` → Neon（`kollab-gateway-neon`）；便宜的日常和批量活用 `kollab-gateway-copy`。直连 Google 的路由不进顺位，也不做兜底。GPT 拒做或空转的改派规则见[派单纪律](dispatch-discipline.md#常见授权与边界写法)。

## 选执行者

先按任务性质定位到一行，再从左往右取第一个可用的；成本相近时选更便宜的。

| 任务性质 | 顺位 |
|---|---|
| 理解意图、许愿提炼、写 brief（前端） | Neon → Fable。都不可用由主会话自己做，不派任何 GPT 档 |
| 最难、最重要的活：复杂编程、关键调研、架构方案、难判断的裁决（第一梯队） | Fable → Neon → Astra |
| 架构、方案的最后定夺 | 轮到 Neon 时不让它单独拍板：交 Astra，或再加一家交叉核。Neon 擅长读意图、写 brief、做复审，架构类判断出错的比例明显更高 |
| 落地类的方案评审、调研、决策 | Astra |
| 复杂后端、重要执行 | Sol |
| 普通执行 | Terra |
| 文案、翻译、UI | Gemini（`agy` → Neon 中转），UI 其次 Sonnet |
| 图片、视频、社媒调研 | Grok（图片也可 GPT） |
| 定时巡检 | Gemini（agy）→ Sol |
| 结构化判断 | JEV |

前端按顺位取第一个可用的；主会话自己正好是取到的那个（比如 Neon 当前不可用而主会话就是 Fable）就直接做，不另派单。其余情况派一张前端单：`fleet-go new <名> --stage brief --goal "<用户原话>"`，它只产出 brief 正文并自己过体检，派单方核对后再派执行者（带 `--brief-from <前端单名>`）。

### 探索、性能、重构类：先放卫星再落地

目标是数量级提升、路径未知的单（性能、重构、从零探索），按模型性格分两步，再回到三段式：

1. **探索**按前端顺位交 Neon（不可用时顺延）：不受现有架构束缚地找方向、出原型、量出每个方向能拿到多少倍。
2. **落地评审**交 GPT（Sol 或 Astra）：挤数字里的水分，查过度 hack，做消融看哪些改动去掉不影响收益，把留下的拆成原子 PR。
3. 各原子 PR 交便宜档执行，再由第一梯队复审。

路径清楚的普通功能和修 bug 不走这条路线，直接三段式。

## 选复审者

执行用便宜档，复审用高级模型：复审只读 diff 和证据，token 远少于执行，把最好的模型放在这里最划算。复审者不只判可放行或不可放行，还要给指导：每条必修项先写对用户的影响和发生频率，再写根因、修复方向、下一轮具体怎么改，让便宜档一次修对；罕见情况只记录、不要求修。

- **必须换人**：复审者不能和 maker 是同一个执行者同一档位；尽量不同厂商，并尽量避开前端提炼者。
- **按风险分档**：
  - 删除、生产、权限、计费、迁移、发布脚本：必须由第一梯队复审。
  - 普通功能：抽查，用 Sol 或 Gemini（agy）。
  - 文案、简单配置、有测试的单点修复：免查（文案验收前的事实核对照旧）。
- **降级要写明**：第一梯队都不可用时按 Sol → Gemini（agy）→ Grok 往下，brief 和报告里注明这次是降级。
- **两轮不过就升级**：同一张单已有两轮不放行，下一轮改由第一梯队复审并直接给出完整修复方案，不再让便宜档反复试。

| maker | 高风险或已升级 | 普通抽查 |
|---|---|---|
| Terra | Fable → Neon → Astra | Sol → Gemini（agy） |
| Sol | Fable → Neon → Astra | Gemini（agy）→ Fable |
| Astra | Fable → Neon → Sol | Sol → Gemini（agy） |
| Gemini（agy、Neon） | Fable → Astra → Neon（maker 是 Neon 时去掉它） | Sol → Fable |
| Fable | Neon → Astra → Sol | Sol → Gemini（agy） |
| Opus、Sonnet、Haiku | Neon → Astra → Fable | Sol → Gemini（agy） |
| Grok | Fable → Neon → Astra | Sol → Gemini（agy） |

这些都是 `fleet-go` 的默认行为：`fleet-go new <名> --for <原单名>` 省略 `--to` 时按上表和调遣令自动选，并把原单的执行者与档位、brief 与报告路径、候选提交、风险档、前几轮复审报告写进复审 brief；`--risk high|normal` 可改风险档。显式 `--to` 选到和 maker 同一个执行者会被拒。顺位定义在源码 `src/routing.py`。
