# 调研工具总清单（一页速查）

被派单的执行者先读 [`executor.md`](executor.md)。变量：`RANKUP=<rankup-skill-dir>`、`BACKLINK=<backlink-skill-dir>`、`OPENCLI=<opencli-skill-dir>`。

**公共额度与浏览器分工**：① **免费优先**：公开 HTTP/API 与免费额度跑完，再动共享面板或付费积分；② **哥飞分两套账**：开放 API 扣积分余额（余额为 0 时免积分 4 接口与 VIP 网页端每日 500 次免费赠送额度仍可用）；③ **共享账号省着用**：Semrush / Similarweb 固定会话串行，严禁并发、严禁 Chrome 与 ego 双活，开工前跑 `pressure.mjs`；④ **浏览器通道**：静态公开页先 `~/bin/pagesift` → 需 JS/交互走查（如看付费墙）用 `ego lite`（`ensure-ego.sh`）→ 需登录态与配额站（哥飞网页端、Semrush、Similarweb、GSC 界面、Trends、ChatGPT）走 `opencli`（真实 Chrome）。详见 [`discipline/browser.md`](discipline/browser.md)、[`discipline/panels.md`](discipline/panels.md)。

## 一、找词（发现候选词与方向）

| 工具 | 入口 / 命令 | 额度与限制 | 细节指针 |
|---|---|---|---|
| 自家 GSC API（含 AI 概览） | `node $RANKUP/scripts/gsc-api.mjs sites --verified-only --table`；查词 `query --property <siteUrl> --days 28 --dimensions query,page`；AI 概览 `ai --all --days 90 --table` | 免费只读 OAuth/SA（`~/.config/gsc-api/`）；仅自有站曝光点击，非全网月搜 | [`capability-map.md` §七](capability-map.md#七收录索引与站长平台) |
| 哥飞免积分接口（新词/托管站/新品） | 带 `WEBCAFE_TOKEN`（或 `~/.config/webcafe/config.json`）`GET https://seo.web.cafe/api/v1/{keywords,hosted,launches}/batches`（均需 `NODE_USE_ENV_PROXY=1`） | **0 积分**（API 余额 0 仍可用）；遇 429 降速 | [`seo-webcafe.md`](seo-webcafe.md) |
| 哥飞 VIP 网页端 & 开放 API | 查 API 余额：`NODE_USE_ENV_PROXY=1 node ~/.agents/skills/gefei/scripts/webcafe.mjs me`；查网页额度：`node $RANKUP/scripts/seo-webcafe.mjs translateMe`；网页端 `https://seo.web.cafe/`（`/kd/` `/ideas/` `/sitekw/`） | API 扣积分（余额 0 时付费接口停用）；VIP 网页端 **每日 500 次免费**，登录态走 `opencli` 真实 Chrome | [`seo-webcafe.md`](seo-webcafe.md) |
| Google Suggest 下拉联想 | `node $RANKUP/scripts/demand/suggest.mjs "<词根>" --hl en --gl us --json` | 免费无限、纯 HTTP、零密钥 | [`seo-data-channels.md`](seo-data-channels.md) |
| X 搜索与原帖追溯 | 搜 X：`grok -p "Search X for <主题>..." --max-turns 3`；读原帖/作者：`node $OPENCLI/scripts/x-research.mjs read "<帖子URL>" --depth 0` 或 `curl -sS "https://api.fxtwitter.com/2/profile/<用户>/statuses"` | Grok 受账号额度限制（用前 `fleet-go context` 核状态，遇 402 退回 `agent-reach` / `x-research.mjs search`）；FxTwitter 免密钥但 `/2/search` 不可用（503），仅读帖与用户 | `opencli` Skill §八 |
| 社媒与社区原话（agent-reach / Reddit / HN / 论坛） | `agent-reach doctor`（查 V2EX/B 站/雪球/RSS/Jina 可用项，Reddit/X 须先解锁）；公开源：`hn-signals.mjs`、`github-trending.mjs`、`webcafe-forum.mjs featured`；Reddit 403 兜底：`opencli google search "site:reddit.com <词>" --lang en --limit 10 -f json` | HN/GitHub 免费无登录；`opencli reddit` 与 `reddit-wishes.mjs` 易遇网络 403/RSS 404，受阻改走 Google `site:reddit.com`；动用户浏览器前先确认 | [`demand-sources/users-and-launches.md`](demand-sources/users-and-launches.md) |
| Similarweb / Semrush 批量扩词 | `node $BACKLINK/scripts/similarweb-keywords.mjs`、`semrush-report.mjs --report keyword-magic` | 共享账号配额站、省着用、串行，登录态走 `opencli` 真实 Chrome | [`capability-map.md` §三](capability-map.md#三选词趋势与竞争度判这个词能不能做) |

## 二、验证需求（趋势、量级、SERP、AI 推荐）

| 工具 | 入口 / 命令 | 额度与限制 | 细节指针 |
|---|---|---|---|
| Google Trends（含 5 年曲线） | `python3 $RANKUP/scripts/gt.py compare "<词>" --geo US --time 5y`（12m 默认同框 `gpts` 估量；新词短窗 `--time 1d --no-gpts`；复用加 `--keep-session` 完后 `close`） | 免费，走 `opencli` 真实 Chrome；易 429，间隔 ≥10s | [`trends.md`](trends.md) |
| Google 实时 SERP | `opencli google search "<问法>" --lang en --limit 10 -f json`（看 AI 概览与页面体验配合 `ego lite`） | 免费，走 `opencli` 真实 Chrome；`serp-query.mjs` 仅作有 key 时的可选兜底 | [`seo-serp.md`](seo-serp.md#serp-取数路线) |
| ChatGPT 自然推荐（GEO） | `node $RANKUP/scripts/geo-loop.mjs --plan ...`（须开临时聊天） | 走 `opencli` 真实 Chrome，默认限速防风控，勿在普通聊天手动问 | [`seo-geo.md`](seo-geo.md#geo-反推测试ai-需求验证流程) |
| Yandex 词量（俄语市场） | `node $RANKUP/scripts/demand/wordstat.mjs --queries-file words.txt --mode top,dynamics,regions --out ws.jsonl`（近 30 天次数、两年月度走势、地区；行首 `=` 查精确词） | 免费，走 `opencli` 真实 Chrome；可续跑，遇验证码即停 | 脚本 `--help` |
| Semrush 批量词量 / KD / CPC | `node $BACKLINK/scripts/semrush-keyword.mjs --bulk --db <cc>`（同国 ≤100 词） | 共享账号配额站、省着用、串行，走 `opencli` 真实 Chrome；先跑 `tools-share-node.mjs list --tool semrush` | [`capability-map.md` §三](capability-map.md#三选词趋势与竞争度判这个词能不能做) |

## 三、看对手（流量渠道、域龄、页面与结构）

| 工具 | 入口 / 命令 | 额度与限制 | 细节指针 |
|---|---|---|---|
| **整站画像（一个或一批）** | `node $BACKLINK/scripts/similarweb-suite.mjs --domains <域,域> --out-dir <目录>`（9 份报表 + 审计）；`semrush-trends.mjs` 同样用法（总访问量口径的国家、来源、主要页面、搜索词） | 共享账号配额站、串行，走 `opencli` 真实 Chrome；都可续跑，额度用完退出码 4 | `backlink` Skill `references/data-source-operations.md`「整站采集」 |
| Similarweb 单项快查 | `node $BACKLINK/scripts/similarweb-query.mjs --domain <域> --report performance`（拆买量加 `--report channels`） | 共享账号配额站、固定会话 `similarweb-nav` 串行，走 `opencli` 真实 Chrome；先跑 `pressure.mjs` | [`discipline/panels.md`](discipline/panels.md) |
| Semrush 竞品概览与排名词 | `node $BACKLINK/scripts/semrush-overview.mjs --domain <域> --db <cc>`；排名词 `semrush-report.mjs --report organic-positions`；搜索竞争对手 `--report organic-competitors` | 共享账号配额站、固定会话 `semrush-nav` 串行，走 `opencli` 真实 Chrome | [`capability-map.md` §四](capability-map.md#四竞品与数据面板判别人是怎么跑起来的) |
| 域龄与首次快照 | `node $RANKUP/scripts/domain-age.mjs <域名>` | 免费纯 HTTP（WHOIS + Wayback 首次快照），核「弱站」是否过期老域重注 | [`demand-sources/validation-chain.md`](demand-sources/validation-chain.md#②五-盘面里有低-dr-站时先查它的域名年龄再查它的流量) |
| 网页正文抽取与竞品走查 | 静态公开页/PDF：`~/bin/pagesift scrape <URL>`（完整内容加 `--full`）；JS/付费墙交互走查：`ego lite`（先 `bash $OPENCLI/scripts/ego/ensure-ego.sh`） | `pagesift` 本地免费零登录（须写全路径 `~/bin/pagesift`），遇 403/CF 质询转 `ego lite` | `~/bin/pagesift --help`、[`discipline/browser.md`](discipline/browser.md) |
| 竞品词族、词缺口与广告 | `node $RANKUP/scripts/demand/sitemap-diff.mjs --domain <域> --slug-words --top-words 20`、`competitor-keyword-gap.mjs`、`ads-transparency.mjs advertisers "<词>"` | 免费纯 HTTP、零密钥，可并行 | [`capability-map.md` §二/四](capability-map.md#二需求挖掘与选题判做什么方向) |

## 四、查收入证据（收银台与公开收入库）

| 工具 | 入口 / 命令 | 额度与限制 | 细节指针 |
|---|---|---|---|
| 哥飞多渠道收款月榜 | 带 `WEBCAFE_TOKEN`（或 `~/.config/webcafe/config.json`）`GET https://seo.web.cafe/api/v2/checkouts/months`（含 Stripe/Creem/Paddle 等）；单站反查 `scripts/demand/stripe-referring.mjs` | 月榜接口 **0 积分**（API 余额 0 仍可用）；`stripe-referring.mjs` 官方分支 1 积分/次 | [`demand-sources/revenue-and-ads.md`](demand-sources/revenue-and-ads.md#二谁已经收到钱了) |
| TrustMRR（Stripe 实连） | `node $RANKUP/scripts/demand/boards.mjs trustmrr --board growth --limit 40 --json`；单站复核 `revenue-site-audit.mjs` | 免费无登录，**唯一可当实收数字**；`website` 需另查详情页 | [`demand-sources/revenue-and-ads.md`](demand-sources/revenue-and-ads.md#收入数字该信谁) |
| Flippa / Acquire / Indie Hackers | 公开页：`~/bin/pagesift scrape https://flippa.com/websites`、`https://acquire.com/`；Indie Hackers 遇 CF 质询走 `ego lite` 或 `opencli google search "site:indiehackers.com <词>" --limit 10 -f json` | 公开列表免费，深查挂牌明细需登录态；自报营收与挂牌价仅作线索，须交查一手流量与收款 | [`demand-sources/revenue-and-ads.md`](demand-sources/revenue-and-ads.md) |

判读与立项裁决只见 [`playbooks/entry.md`](playbooks/entry.md#4--判读)（含需求核对四条），全量脚本底账见 [`capability-map.md`](capability-map.md)。
