# yan-skills

[Yan](https://github.com/example-owner) 的 agent skills —— 自用打磨、实测可跑，适用于 Claude Code / Codex / Cursor 及任何兼容 SKILL.md 的平台。

Agent skills by [Yan](https://github.com/example-owner), battle-tested in daily use. Works with Claude Code, Codex CLI, Cursor, and any SKILL.md-compatible platform.

## 安装 / Install

```bash
# 交互式选择
npx skills add example-owner/yan-skills

# 全局安装仓库内全部 Skills
npx skills add example-owner/yan-skills -g --all
```

## Skills

### [`gt`](gt/) — Google Trends 查询 + SEO 选词工作流

四个基础查询：关键词热度对比曲线、地区热度分布、相关飙升查询、每日热搜榜。脚本自带 venv 自举，处理好了 pytrends 的 urllib3 兼容坑和限流提示。

真正的价值在三套内置工作流：

- **W1 小语种市场探测**：全球扫描 over-index 国家 → 趋势健康度筛选 → 本地语 vs 英语内容决策 → 挖当地真实搜法
- **W2 模糊词 → 可做站的 SEO 词**：多角度扩词（痛点/对比/场景/问句）→ Google Trends 验证收敛 → 输出可执行决策表
- **W3 新兴趋势捕捉**：rising 词雷达 + 新词 vs 类目老词对比，区分起飞和昙花一现

依赖：python3（`hot` 子命令额外需要 [opencli](https://github.com/jackwener/opencli)，可选）。

### [`autopilot`](autopilot/) — 一句话到无人值守执行完毕

接收一句模糊指令，自动调查、分类、拆解为阶段计划、选 skill、定完成判定，然后无人值守执行到底 —— 包括自动部署、自动 E2E 测试、自动代码 review，不跳过任何阶段。

依赖：无。

### [`rankup`](rankup/) — 数据驱动的 SEO 优化工作流与经验库

从 GSC、Google Suggest、SERP 和真实性能数据出发，完成关键词判断、技术体检、页面落地、上线验证与经验沉淀。支持多项目 `.rankup/` 知识目录和 `rankup init` 全面接入流程。

依赖：按具体数据通道和编排场景选用 Chrome、curl 或其他配套 skills。

### [`backlink`](backlink/) — 自动化目录提交与外链发布工作流

通过 Mac Mini 上的 `bb-browser` 批量处理免费目录提交，并覆盖 IndexNow、Awesome List、公开引用仓库、结果复核与链接属性验证。

依赖：Mac Mini SSH、Node.js 18+、`bb-browser`。

### [`backlink-analyzer`](backlink-analyzer/) — 外链质量、风险与竞争缺口分析

分析 referring domains、链接质量、锚文本、毒性风险、竞品链接交集和外链建设机会，附带报告、评分与外联模板。

来源：[aaron-he-zhu/seo-geo-claude-skills](https://github.com/aaron-he-zhu/seo-geo-claude-skills)，Apache-2.0；许可证保留在 Skill 目录内。

## License

除另有标注的第三方 Skill 外，仓库内容采用 MIT License。`backlink-analyzer` 保留其上游 Apache-2.0 许可证与归属说明。
