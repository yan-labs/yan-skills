---
name: blog
description: 站内文章与模型页上线（/models/、blog、模型产品对比）。触发：/blog、写文章、模型页、对比文、封面配图、参考视频、评论墙、参数表、文章标准化。
---

# blog · 我们自己的文章流程

本 Skill 规定示例站点一类站点的文章页生产顺序、分工与硬约束，细节指到对应 Skill。

## 核心铁律：不自编

文章价值在可信：把“找资料”“写”“核对”拆开。每个事实、数字、引文、评价都要能指回 `sources/<slug>.json` 中可访问的一手来源；我们只写衔接梳理与代码生成的站内计价/参数。拿不到来源的内容不写，记入报告「缺口」。

## 谁做什么

全局派单分工以 `~/.agent-fleet/README.md`「派单分工」为唯一真源；派单一律用 `fleet-go new`（`run_in_background`，不加 `&`），模板见 `references/roles.md` 与 `references/writer-brief.md`。

| 环节 | 执行者 | 说明 |
|---|---|---|
| X 平台调研（帖子、热点、评价、对比） | **Grok**（`--to grok`） | 带原始链接、作者、日期、是否含视频 |
| YouTube / Reddit / 官方文档与定价调研 | **Apily Neon**（`--to gemini --model apily-neon --xhigh --auth readonly-web`） | 一手资料优先，需浏览器用 `opencli` |
| 画布设计与 UI 组件/页面实现 | **Claude Sonnet 子代理**（画布上传交 Haiku 子代理） | 先 UI library 后页面（见 `/design`） |
| 非 UI 编码（schema、深链接、数据源、迁移） | **Apily Neon**（`--to gemini --model apily-neon --xhigh`） | 重大架构取舍可加 Fable/Opus |
| **成文** | **Apily Neon**（`--to gemini --model apily-neon --xhigh`） | 仅用 `sources` 资料做衔接与梳理，正面表述 |
| **成文 / 代码 / SEO 独立复核** | 新会话优先 **Codex**（`--to gpt --auth review --action 只读`），没额度用 Claude 子代理或 Neon | 不用 Opus/Fable；对照 `sources` 核事实与遗漏，maker 与 checker 不同会话 |
| **封面图**（每篇一张海报式封面） | `/imagegen`（详见 `references/cover.md`） | 好莱坞大片感，无文字/logo/商标/真实人物 |
| 部署与线上回读 | 按 `agent-fleet` 部署模板，生产只读回读 | 生产不做真实付费验证 |

## 流程（一次做完，不往后排期）

每步产物写入报告目录并更新项目接力记录（`rankup` 接力协议）：

1. **摸底**：只读核查当前路由、组件、schema、深链接与计价数据源（Apily Neon）。
2. **画布**：在同一张设计画布新建/更新“文章页标准”页，先 UI library 再画 model 页、blog、模型对比、产品对比四类模板（`/design`）。
3. **组件实现**：公共组件 + 向后兼容 schema + `/generator` 深链接 + X 嵌入 + shadcn 图表 + 站内计价自动生成参数表与积分图表（frontmatter 只声明 `model`/`xKind`，不手写数字）。URL、canonical 不变，JSON-LD 只增不改；草稿与 `gaps` 不进构建产物，详见 `references/components.md`。
4. **资料采集**：每篇落盘 `sources/<slug>.json`（格式见 `references/sources.md`），X 交 Grok，其余交 Apily Neon；逐条验活并核对日期与作者。
5. **成文**：Apily Neon 按 `references/writer-brief.md` 写；输入为 `sources`、站内参数表与文章骨架。
6. **成文核对**：按 `references/writer-brief.md` 清单做只读独立复核，必修项改完后再入库。
7. **封面图**：按 `references/cover.md` 用 `/imagegen` 生成并转 webp，写入 frontmatter（cover、og 图同源）。
8. **迁移与接入**：写入 `content/articles/**`，配齐三处引导 card（首屏、文中、文末）、YouTube iframe、X 评论墙、Reddit 链接、Prompt 集合卡（如有）与参数/对比表。站点引擎建站按 write 的 `references/cards/site-page.md`「落稿与验收：有站点引擎时」写入。
9. **代码与 SEO 复核**：按 `~/.agent-fleet/README.md`「派单分工」另开只读独立复核（优先 Codex `--to gpt --auth review --action 只读`），修必修项。
10. **部署与回读**：生产部署后只读回读（页面、嵌入可播、JSON-LD、canonical、截图并排）并推 IndexNow；站点引擎改为引擎发布加正式域名回读。
11. **评判**：按 `references/review-eval.md`（哥飞 AI 评分、AITDK、ChatGPT 匿名问答）检验，不达标回到第 5 步。

## 页面必备件（模型页）

首屏（封面、标题、摘要、事实条、引导 card）→ 文章介绍 → YouTube 宽屏 iframe → 参数/价格表（入参出参、时长、每条与每秒积分）→ Prompt 集合卡（如有）→ 社区评价墙（X share card）+ Reddit 链接 → 积分图表 → 文中引导 card → FAQ → 资料来源（官方在前、独立评测在后）→ 文末引导 card → 相关内链。引导 card 跳 `/generator` 并带模型参数；对比文将参数表换为「我们 vs 他们」价格功能表，竞品数据仅用有出处的采集。顺序与组件见 `references/components.md`。

## 联动的 Skill

- `agent-fleet`（派单与插话）、`rankup`（接力、SEO/GEO 判据与评判脚本，不在此重复）、`write`（写作纪律、红线与 `scripts/check.py`）、`gefei`（评分与关键词）、`opencli`（登录态浏览器）、`design`（画布）、`imagegen`（配图）。

## 做完怎么交

报告写明：每篇 `sources` 条数与类型、缺口、成文与独立复核的改动摘要、评判分数、线上回读证据；未验证项注明「未验证」。
