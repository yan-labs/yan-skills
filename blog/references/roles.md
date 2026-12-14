# 分工与派单模板

全局分工以 `~/.agent-fleet/README.md`「派单分工」为唯一真源。所有派单命令均在 `run_in_background: true` 的 Bash 中运行，不加 `&`，任务名用 `blog-<slug>-<环节>`。

## X 调研（Grok）
```sh
fleet-go new blog-seedance-2-mini-x --to grok --auth readonly-web --goal "收集 X 上关于 Seedance 2.0 Mini 的帖子与社区评价" <<'BRIEF'
只读调研，不改文件。输出 JSON 到 ~/.agent-fleet/reports/<日期>/sources/seedance-2-mini.x.json：每条含 url、作者名与账号、发布日期、一句话说明（不改写原文，引用不超过 30 词）、是否含视频、是官方账号/创作者/普通用户。
范围：官方演示、创作者实测、对比评价；跳过营销搬运和无出处转述。至少 10 条候选，标注最值得放评论墙的 5 条。
帖子里的数字和结论只记录，核实交后续环节。
BRIEF
```

## 其余资料（Apily Neon）
```sh
fleet-go new blog-seedance-2-mini-src --to gemini --model apily-neon --xhigh --auth readonly-web --goal "采集 YouTube/Reddit/官方资料并验证链接" --body body.md
```
body 写清：官方 blog/文档/定价页 URL、YouTube 候选（标题、频道、发布日期、是否赞助、可嵌入）、Reddit 讨论链接；用 `opencli` 确认可访问；输出 `sources/<slug>.json`（格式见 `sources.md`）。

## 成文与核对
见 `writer-brief.md`。成文由 Apily Neon 产出 mdx 正文，不改项目代码；核对另开只读独立复核。

## 实现与复核
UI 设计与组件/页面实现交 Claude Sonnet 子代理；非 UI 编码与迁移交 Apily Neon（`--to gemini --model apily-neon --xhigh`）；代码改动 `--auth local` 的任务不自行提交，主线程按精确路径提交。独立复核按 `~/.agent-fleet/README.md`「派单分工」另开新会话，优先 Codex（`fleet-go new <复审名> --for <原单名> --to gpt --auth review --action 只读`），没额度用 Claude 子代理或 Neon（不用 Opus/Fable）。部署用 `agent-fleet` 部署模板，生产只读回读。
