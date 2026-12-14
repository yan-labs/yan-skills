# 分工与派单模板

按 `~/.agent-fleet/README.md`「派单分工」选执行者。将所选执行者参数加到以下命令。任务名用 `blog-<slug>-<环节>`，让 Bash 以 `run_in_background: true` 启动。

## X 调研
```sh
fleet-go new blog-seedance-2-mini-x --auth readonly-web --goal "收集 X 上关于 Seedance 2.0 Mini 的帖子与社区评价" <<'BRIEF'
只读调研，不改文件。输出 JSON 到 ~/.agent-fleet/reports/<日期>/sources/seedance-2-mini.x.json：每条含 url、作者名与账号、发布日期、一句话说明（不改写原文，引用不超过 30 词）、是否含视频、是官方账号/创作者/普通用户。
范围：官方演示、创作者实测、对比评价；跳过营销搬运和无出处转述。至少 10 条候选，标注最值得放评论墙的 5 条。
帖子里的数字和结论只记录，核实交后续环节。
BRIEF
```

## 其余资料
```sh
fleet-go new blog-seedance-2-mini-src --auth readonly-web --goal "采集 YouTube/Reddit/官方资料并验证链接" --body body.md
```
body 写清：官方 blog/文档/定价页 URL、YouTube 候选（标题、频道、发布日期、是否赞助、可嵌入）、Reddit 讨论链接；用 `opencli` 确认可访问；输出 `sources/<slug>.json`（格式见 `sources.md`）。

## 成文与核对
见[成文与复核模板](writer-brief.md)。成文交付 MDX 正文，项目代码由实现任务负责。

## 实现与复核
代码改动用 `--auth local` 时由主线程按精确路径提交。另开只读会话复核。部署用 `agent-fleet` 模板，生产只读回读。
