# 区域搜索引擎：Naver、Yandex 与 DuckDuckGo

> 从 [`search-platforms.md`](../search-platforms.md) 拆出；顺序表与通用验证规则仍在主文件。

### 步骤 5：Naver Search Advisor（仅韩国市场）

只在项目有韩文版（`/ko` 或 `.kr` 域名）时做，否则跳过。Naver 虽经 IndexNow 被动收 URL，但站点诊断、收录状态、搜索分析只有 Naver Search Advisor（`https://searchadvisor.naver.com/`）能给，不注册就没有数据。

脚本 `scripts/naver-setup.mjs`（`status` / `register` / `submit-sitemap`）：

```bash
node <rankup-skill-dir>/scripts/naver-setup.mjs status --site example.com
node <rankup-skill-dir>/scripts/naver-setup.mjs register --site example.com        # 注册站点并取验证 meta 标签
node <rankup-skill-dir>/scripts/naver-setup.mjs submit-sitemap --site example.com  # 验证通过后
```

- 所有权验证有人机验证：脚本取出 meta 标签内容但无法点验证；用户部署 meta 后须在浏览器手动完成验证。
- 输出是证据不是结论（2026-08-30 双证人化）：`submit-sitemap` 每步截图落 `.rankup/evidence/naver-setup-<ts>/`，结束时报「页面回读命中/未命中哪些文案 + suggested」。eval 超时（读不到页面）不算提交成功，成没成看最后一张截图。
- 验证方式优先 HTML meta：`{ name: "naver-site-verification", content: NAVER_SITE_VERIFICATION }`；也支持 HTML 文件上传和 DNS TXT。
- 验证后：提交 sitemap（脚本，或后台「要求 > Sitemap 提交」，地址 `https://example.com/sitemap.xml`）；Naver 额外支持 RSS 提交，对博客/内容站有加速收录效果；上线后跑一次「网站诊断」（标准与 Lighthouse 不完全重叠）记进 `.rankup/audit.md`。
- Naver 账号注册可能要韩国手机号验证，是用户本人的事，不代做；没有就试邮箱注册的国际版流程。
- 日本以外的 Yahoo 用 Bing 引擎，日本 Yahoo 用 Google 引擎：做日本市场 GSC 已覆盖，其他市场 Bing Webmaster 已覆盖 Yahoo，不需额外接。
- Naver 爬虫 User-Agent 是 `Yeti`，确认 `robots.txt` 没误拦。

### 步骤 6：Yandex Webmaster

建议所有站点都接：Yandex 俄罗斯市场占有率超 60%，是 IndexNow 共同创建者，注册 Webmaster 能拿收录状态与搜索分析；它对行为指标（停留时长、跳出率、点击率）的权重远高于 Google，这些数据本身有参考价值。入口 `https://webmaster.yandex.com/`。

脚本 `scripts/yandex-setup.mjs`（`status` / `add-site` / `verify`）是默认路径，不手工点后台：添加站点、选 DNS record 验证、把 TXT 写进 Cloudflare、点 Verify 全由脚本完成，只有 DNS 传播要等。

```bash
node <rankup-skill-dir>/scripts/yandex-setup.mjs status --site https://example.com     # 只读
# 添加站点 + 从页面 DOM 取 DNS TXT 值 + 写进 Cloudflare DNS（站点已存在、TXT 已存在都识别并跳过）
node <rankup-skill-dir>/scripts/yandex-setup.mjs add-site --site https://example.com
node <rankup-skill-dir>/scripts/yandex-setup.mjs add-site --site https://example.com --submit-sitemap   # 验证 pending 也提交 sitemap
node <rankup-skill-dir>/scripts/yandex-setup.mjs verify --site https://example.com     # DNS 传播到权威 NS 之后
```

两个 UI 竞态坑（2026-09-13 两站复现，脚本已内置对策）：
1. Add 按钮首次点击常不生效（值已写进输入框但页面停在原地）：判据是点击后 URL 是否变成该站点的 access 设置页，没变就对同一目标重试，`--max-retries` 控上限（默认 3）。
2. Verify 同理但更隐蔽：点击后页面文案不变，opencli 的 `click` 永远返回成功，唯一可靠判据是网络请求：生效的那次会打 `POST .../gate/verification/verify/` 并返回 2xx。脚本用 `opencli browser <s> network --since Ns` 判定，没命中就重试。

边界事实：验证 pending（「Check is in progress, it can take up to two days」）时，`webmaster-sitemap.mjs yandex status/submit` 照样能访问 Indexing/Sitemap 页并提交成功；站点加入账号就已解锁，不必等验证通过。

验证方式：优先 HTML meta `{ name: "yandex-verification", content: YANDEX_VERIFICATION }`；也支持 HTML 文件（文件名 `yandex_<验证码>.html`，内容必须精确匹配模板，不能有额外标签/CSS/JS）和 DNS TXT（值 `yandex-verification: <验证码>`）。WHOIS 验证已于 2025 年移除。添加站点须填精确协议和子域（`https://` vs `http://`、`www` vs 非 `www` 是不同资源）。

验证后：
1. 提交 sitemap（「Indexing > Sitemap files」，也可在 `robots.txt` 用 `Sitemap:` 声明）：只接受 XML 和 TXT，不支持 RSS/Atom；两周内处理完；手动触发重新处理每个 host 限 10 次，之后等 30 天。
2. 在「Site region settings」设目标地区：Yandex 是城市级地域搜索引擎，约 30% 查询结果因地区而异；设置需人工审核（几天到几周）。
3. 可选但推荐：关联 Yandex Metrica（免费分析，「Settings > Yandex Metrica tags」），可加速收录。
4. 看「Site diagnostics」（缺失 meta、HTTP 错误、重复内容、安全问题，标准与 Lighthouse 不完全重叠）；用「Robots.txt analysis」验证规则。

爬虫与 robots.txt：
- 主爬虫 `YandexBot`（`Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)`）；`User-agent: Yandex` 覆盖全部 Yandex 机器人（图片、视频、广告等），`User-agent: YandexBot` 只针对主索引爬虫；确认没误拦。
- `Clean-param` 是 Yandex 独有指令，告诉爬虫哪些 URL 参数不影响内容：`Clean-param: utm_source&utm_medium&ref /`。
- `Crawl-delay` 已于 2018 年弃用，改用后台抓取速率设置。

注意：
- Yandex 账号用邮箱即可在 `passport.yandex.com` 注册，无特殊限制。
- Turbo Pages 已于 2025-04-01 停用，不再投入。
- 行为因素权重极高（2023 年源码泄漏确认约 0.8）：点击率、停留时长、跳出率、滚动深度、回访率。人为刷点击触发「PF filter」惩罚，绝对不做。
- 商业查询有独立排名因子：联系方式、法人信息、配送/支付/退货页面、产品卡片完整度、价格透明度；做电商站时参考。

### DuckDuckGo：无需额外操作

DuckDuckGo 没有站长工具和站点提交入口，结果主要来自 Bing 索引：提交 Bing Webmaster 即覆盖它（步骤 3 已做）。其爬虫 `DuckDuckBot`（User-Agent `DuckDuckBot/1.1`）补充特定功能与即时回答，确认 `robots.txt` 没误拦即可。
