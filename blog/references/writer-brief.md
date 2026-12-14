# 成文与复核 brief 模板

## 成文（Apily Neon）
```sh
fleet-go new blog-<slug>-write --to gemini --model apily-neon --xhigh --goal "按资料写 <模型/主题> 文章" --body body.md
```
body 必含：
1. 输入：`sources/<slug>.json`（全部条目都要用上或说明不用原因）、站内参数表数据（代码生成的 JSON，直接引用不改数字）、文章骨架（frontmatter 字段与章节顺序）。
2. 目标读者、搜索意图与主关键词（来自 keyword 研究）。
3. 写法：英文正面表述，只做衔接、梳理与对比归纳；每段事实标注来源 URL；评价写明作者/账号与日期；除直接引用原文外不用「最佳」「领先」等比较级。
4. 禁止：编造数字、效果、日期、人名；写 `sources` 之外的事实；改参数表数字；隐去赞助视频的赞助披露。
5. 输出：只输出 mdx 正文与 frontmatter 草案，缺口以 `<!-- GAP: ... -->` 标出，不自行补齐。
6. 写法纪律（给指针不抄规则）：读 write 的 `references/executor.md`、`references/check.md`、`references/official/google-content.md`，交稿前跑 `scripts/check.py` 且硬禁清零；语气遵守 `agent-fleet` 的 copy-voice 规范。

## 成文核对（独立复核）
按 `~/.agent-fleet/README.md`「派单分工」另开新会话只读复核（优先 Codex，没额度用 Claude 子代理或 Neon）：
```sh
fleet-go new blog-<slug>-review --for blog-<slug>-write --to gpt --auth review --action 只读 --goal "对照 sources 核对 <slug> 文章" --body body.md
```
核对清单（逐条答「通过 / 不通过 / 证据位置」，列出必修改动项，修改完成并复验通过后再入库）：
1. 每个事实、数字、引文都能对上 `sources` 条目，对不上的删除或标缺口。
2. 引文长度、署名、日期与赞助披露完整保留。
3. 站内参数与价格与参数表数据一致，无手写数字。
4. 无夸大、绝对化、无出处比较级；对比文竞品数据均有出处。
5. YouTube iframe、X 评论墙、Reddit 链接、Prompt 集合卡（如有）与三处引导 card 齐全。
6. 语气正面、衔接自然、无 AI 腔套话；标题与描述含主关键词且不堆词。
7. 内链、related 与 FAQ 真实回答搜索意图。
8. 按 write 的 `references/cards/review.md` 第 2、3 条核对官方层与体检（不通过记 G 编号，核实 `check.py` 硬禁为 0）。
