# SEO：AI Agent 就绪度扫描

> 渐进式加载：本篇只讲 `is-agentic.mjs` 扫描脚本的全套用法。

```bash
## 扫描并输出报告
node <rankup-skill-dir>/scripts/is-agentic.mjs scan <domain>

## 扫描并存入 .rankup/agentic/<domain>/
node <rankup-skill-dir>/scripts/is-agentic.mjs scan <domain> --save

## 与上次对比
node <rankup-skill-dir>/scripts/is-agentic.mjs diff <domain>

## 查看历史分数
node <rankup-skill-dir>/scripts/is-agentic.mjs history <domain>
```

**评分模型**（满分 100 + 5 附加）：

| 层级 | 分值池 | 含义 |
|---|---|---|
| Essential | 80 分 | AI 代理能否进入、读取、操作公开站点 |
| Recommended | 20 分 | 增强代理交互的最佳实践 |
| Bonus | +5 上限 | 新兴格式，不扣分 |

不适用的检查项自动排除（没有 API 的站不会因缺 OpenAPI 扣分）。

**Essential 检查项**（决定 80% 的分数）：

| 检查项 | 判据 | 怎么修 |
|---|---|---|
| Agent crawler reachability | 主要 AI 爬虫 UA 能访问 | robots.txt 允许 ChatGPT-User / ClaudeBot / Google-Extended |
| Not blocked by bot detection | WAF 不拦 AI UA | 检查 Bot Fight Mode 等防护规则 |
| Content without JavaScript | 原始 HTML 有 H1 + 500+ 字符 | SSR 首页，确保无 JS 也有实质内容 |
| Agent-friendly 404s | 不存在的路径返回真 404（非 200 + 空壳） | 404 页面返回 markdown 正文指向 sitemap/llms.txt |
| Redirect hygiene | 无 meta-refresh / JS-only 重定向 | 全用 HTTP 301/302 |
| Markdown content negotiation | `Accept: text/markdown` 时返回 markdown + `Vary: Accept` | 中间件按 Accept 头协商内容格式 |
| Content behind auth | 内容页无登录墙 | 确保公开页面不跳登录 |

**Recommended 检查项**（常见扣分项）：

| 检查项 | 要点 |
|---|---|
| Sitemap | `/sitemap.xml` 存在且有效 |
| JSON-LD structured data | 首页有 Organization/SoftwareApplication 等身份类型 |
| Trust anchor pages | `/about`、`/contact`、`/privacy` 各 500+ 字符 |
| Metadata completeness | canonical、lang、og:image、og:type 齐全 |
| Content efficiency | 文本占 HTML ≥ 5% |
| Agent instruction / when-to-use | llms.txt 或 agent-instructions 文件说明「什么时候该用我」 |
| Organization schema | 含 contactPoint 和 address |
| Brand name discoverability | 品牌名搜索能找到自己 |

**Bonus 信号**（加分项，对工具站/SaaS 最相关的）：

- `llms.txt` 存在且格式规范、链接可访问
- JSON-LD `sameAs` 指向 GitHub/LinkedIn/Wikipedia
- sitemap 的 `lastmod` 新鲜
- Schema 类型丰富（FAQPage、Service 等）
- HTTP `Link` 头（RFC 8288）
- MCP server / 注册表条目
- OpenAPI spec、SDK 包、CLI 工具
- skills.sh 上架、ChatGPT Apps 上架
- `pricing.md`、`agent.txt` / `agents.md`

**什么时候跑**：

1. **上线后第一次**（lifecycle 段 4 闸门 4 出基线，段 5 绑正式域名后复跑）：存基线，`--save`。
2. **每轮 SEO 优化收尾时**（段 7 · 7.2/7.3）：`diff` 对比改进。
3. **接入新的 AI 代理表面（MCP、OpenAPI、Skills）后**：验证得分变化。

**注意**：llms.txt 对 Google Search 无用（官方已否定），对被 ChatGPT 引用无收益证据（见 [`seo-ai-search.md`](seo-ai-search.md)），对 AI 代理生态是否有用也没有可靠来源。成本低，闸门仍按 checklists 执行；它只是 Bonus 项，不要为它牺牲 Essential 层级的修复优先级。

#### 两条取分路径，以及一个会让「修完再 diff」失效的缓存

【实测，2026-08-22】

| 路径 | 命令 | 它到底做了什么 |
|---|---|---|
| 原始 CLI | `npx is-agentic <域名>`（加 `--json` 出结构化） | 取**最新已存在的报告**；只有该域名从未被扫过才真去扫 |
| 本 Skill 包装 | `is-agentic.mjs scan <域名> [--save]` | 先 `GET is-agentic.com/api/v1/report`，**404 才回退 `npx is-agentic`**。多出 `--save` 存档、`diff`、`history` |

只看分数用 `npx is-agentic <域名>` 最快；要前后对比才用 `--save` + `diff`。

**报告已存在时，「修完再 `diff` 看涨了几分」失效。** CLI 只有 `--json` 和 `--help`，**没有强制重扫开关**。同一域名同一天，本地存档、报告 API、`npx` 三条路返回的 `scanned_at` 完全相同（`2026-08-22T13:50:39.325Z`），分数同为 75：改完代码立刻重跑，拿到的还是改之前的报告，会误得出「修复没生效」，实际是根本没重新测量。

规矩：
1. `diff` 前先核对两份报告的 `scanned_at` **确实不同**；相同就没有新数据，任何「涨了几分」的结论都不成立。
2. 要新数据，得去有「重新扫描」控件的地方触发（is-agentic.com 网页报告页，或 Cloudflare 代理就绪面板的「重新扫描」），CLI 触发不了。
3. 同一天两次 `--save` 可能存的是同一份数据；判据永远是 `scanned_at`，不是文件名。

未确认：报告缓存多久过期、有无自动重扫周期。若 CLI 加了 `--force` 之类开关，这一节要重测重写。

#### 单站分数配一个全网分母：Cloudflare Radar Agent Readiness

`is-agentic.mjs` 报告里的「高级集成 0/8」没有分母就看不出是「你没做」还是「全网基本没人做」。Cloudflare Radar 的 Agent Readiness 端点提供分母。

**它不是站点扫描器。** 端点 `GET https://api.cloudflare.com/client/v4/radar/agent_readiness/summary/CHECK`，`dimension` 是路径段，枚举只有 `CHECK`；可选查询参数 `date`、`domainCategory`、`name`、`format`（`JSON`/`CSV`）。**没有 `url` 参数**，返回的是全网抽样域名的聚合通过率，不针对具体网站。

工具：`scripts/cf-agent-baseline.mjs`。认证顺序：`--token` → `CLOUDFLARE_API_TOKEN` 环境变量 → 本机 wrangler 的 OAuth token（`~/.wrangler` 或 macOS 的 `~/Library/Preferences/.wrangler` 下 `config/default.toml` 的 `oauth_token`）。**必须显式带 `User-Agent`**，缺了拿到 HTML 错误页而不是 JSON（同一个坑见 `seo-webcafe.md`）。

```bash
## 拉全网基线，按通过率排序打印
node <rankup-skill-dir>/scripts/cf-agent-baseline.mjs fetch

## 存入 .rankup/agentic/baseline/<date>.json
node <rankup-skill-dir>/scripts/cf-agent-baseline.mjs fetch --save

## 按行业分类过滤
node <rankup-skill-dir>/scripts/cf-agent-baseline.mjs fetch --category Technology

## 对照某次 is-agentic.mjs 单站扫描，把失败项和全网通过率并排显示
node <rankup-skill-dir>/scripts/cf-agent-baseline.mjs --compare <is-agentic-scan.json>
```

**全网通过率**（2026-08-17 数据，107985/160188 个域名扫描成功；会漂移，引用前 `fetch` 重拉）：

| 检查项 | 通过率 |
|---|---|
| robots.txt 存在 | 83.9% |
| robots.txt 含 AI 爬虫规则 | 80.9% |
| sitemap 存在 | 69.1% |
| Markdown 内容协商（Accept: text/markdown） | 10.3% |
| OAuth Discovery | 9.6% |
| HTTP Link 头（RFC 8288） | 9.3% |
| OAuth Protected Resource | 8.7% |
| UCP | 8.1% |
| Content Signals | 8.1% |
| API Catalog | 0.5% |
| Agent Skills | 0.4% |
| MCP Server Card | 0.3% |
| Web Bot Auth | 0.1% |
| A2A Agent Card / ACP / MPP / x402 / AP2 | ~0.0% |
| WebMCP | 0（107985 个里一个都没有） |

**解读规则**：单站分数对着这份分母看才有意义。`webMcp` 全网 0/107985，追一项没人做到的检查，价值几乎总低于它挤占的工作；robots.txt / sitemap 这类 80%+ 通过率的项单站没做到才是真实差距，优先修。

`--compare` 只并排给出「站点现状 + 全网通过率（分子/分母）」，不给优先级：全网 8% 通过可能是这项难做，也可能是所有人都还没做（先发优势）；90% 通过的项若不适用你的站型，修了也没收益。先修哪个由读的人定。

**`--compare` 的边界**：`is-agentic.mjs` 的检查项与这个端点的检查项**不是 1:1**（前者查 404 语义、无 JS 内容、品牌可发现性、Organization schema、trust anchor 页面；后者是全网协议/格式采纳率）。脚本只在概念完全一致时连线（目前唯一确认的一条：Markdown 内容协商），其余列进「未能对照」，不做假映射。

**什么时候跑**：`is-agentic.mjs` 输出「高级集成」类低分时，先跑一次 `--compare` 判断是全网通病还是真实差距，再决定要不要修。
