# new.web.cafe（哥飞社区论坛）接口地图与取数 SOP

`new.web.cafe`（社区论坛：悬赏/经验/帖子/教程）与 `seo.web.cafe`（SEO 工具箱，见 [`seo-webcafe.md`](seo-webcafe.md)）是两个独立站。脚本：[`../scripts/webcafe-forum.mjs`](../scripts/webcafe-forum.mjs)、[`../scripts/webcafe-transport.mjs`](../scripts/webcafe-transport.mjs)、[`../scripts/webcafe-rsc.mjs`](../scripts/webcafe-rsc.mjs)。

## 核心架构与红线

- **两种渲染**：`/ask/*` 有 JSON API（`/api/ask/*`）；`/experiences`、`/topics`、`/tutorials` 是 Next.js SSR（无内容 API，正文在 HTML 的 `self.__next_f` RSC flight 里）。先看 network 有无 `/api/`，别瞎猜路径。
- **只读红线**：运行在用户本人真实账号上，脚本**只做 GET**；严禁自动解锁（真花钱，`unlock_price` 单位分）、支付、投票、点赞、打赏、提交答案或改设置。

## 一、匿名降级与正文为空的四类判据

**匿名不会 401，会静默返回 200 + 完整条目列表但把正文置空、票数归零、`visible: false`。** 判断是否拿到正文绝不看状态码，看 `access_evidence`（`bounty.viewer` 原始字段）与 `suggested_access`：

| `suggested_access` | 判据 | 处置 |
|---|---|---|
| `full` | `viewer.canSeeAll === true`（答过/付过/投过任一即可，**别看 `hasUnlocked`**） | 拿全了 |
| `anonymous` | `viewer.isLoggedIn === false` | 没登录；`--transport auto` 会自动升级浏览器 |
| `sealed` | 已登录且 `status` ∈ funding/collecting/open/answering | 答题期全员封存，等进入 `voting` |
| `needs-unlock` | 已登录，voting/settled 但 `canSeeAll === false` | 需付费解锁，脚本停下交用户决定 |

## 二、悬赏（bounty）与问答（round）接口要点

- **别混两种产品**：`round`（1v1 付费问答，列表 `/api/ask/publicRounds`，详情 `/api/ask/question/<root_uid>`——**必须传 `root_uid` 不是列表 `uid`**，付费墙只挡 `answer_content`）；`bounty`（众筹悬赏，列表 `/api/ask/bounty/list`，详情 `/api/ask/bounty/<uid>`）。
- **bounty 分两种 `kind`**：`answer` 内容在 `answers[]`；`collect`（征集榜单）内容在 **`collect.board[]`**（`answers[]` 为空，别误判 0 条！榜单到 `open` 阶段才可见，`submitters[].note` 是最有价值的推荐理由）。
- **常用 API**：`bounty/list`（一页到底）、`bounty/<uid>/comments`（匿名 `locked:true` 非无评论）、`publicRounds`、`featured`、`home`、`experts`（`pageSize` 封顶 50）、`activity`、`/api/auth/session`（登录探针，未登录返回 `null`）。
- **静默坑**：
  - 传错 `status` / `mine` / `sort` / `pageSize` 均**不报错**直接回默认；翻过尾页回 `200 + list:[]`，别当错误重试。
  - 货币单位混用：`1 咖啡豆 = 10 分 = 0.1 元`；`*_fen` 是分，**round 的 `price` 和 `tip_total` 没有 `_fen` 后缀但单位也是分**（易错 100 倍）。
  - `fold_count > 0`（被折叠答案）常藏高价值方法，按 `vote_count` 排序但绝不丢弃折叠项。
  - 批量抓正文时的 `FUSE = 5` 熔断治的是**会话掉线**（不是限流），触发后自动重登重排队尾。

## 三、经验 / 帖子 / 教程（RSC 解析）

- **分页只认路径段 `/experiences/<N>`、`/topics/<N>`、`/tutorial/<col>/<N>`**，`?page=N` 会静默返回第 1 页；终止看 `pageData.totalPage`（越界可能返回 308）。
- **登录墙**：元数据匿名可见，正文 `markdown` 匿名恒空；`--transport auto` 靠 `gated` 标志自动升级浏览器。`/experiences/<1..10>` 登录后列表直接带全文（10 次请求拿全），`/topics` 列表无正文须逐条抓详情。
- **路径陷阱**：详情是单数 `/topic/<uid>`（复数 `/topics/<uid>` 静默返回第 1 页）、文章是 `/tutorial/detail/<uid>`（不是 `/tutorial/<uid>`）、翻所有教程须按专栏下钻。

## 四、站内搜索、群聊归档与哥飞.ai

- **站内搜索**：`/search?q=<词>&page=<n>`（只认 `q`，匿名 307 跳首页，无 JSON 端点，每页 30 条，覆盖经验/帖子/教程、不含悬赏与群聊）；**别加 `RSC: 1` 头**（返空结果）；别用顶栏受控框，直接拼 URL。
- **群聊归档（`/messages`，14 个微信群原文）**：`POST /api/community/message/search-message`（需登录，匿名 401，**硬上限 50 条且静默忽略 `limit/page`**，要更多须换词或 `--room` 逐群查）。直接查原文不消耗 AI 额度；官方 `knowledge_search` 仅给节选且无原链接，综合归纳才用官方 `gefei` Skill 的 `knowledge_ask`。
- **哥飞.ai（`/chat`）**：与 `seo.web.cafe` 是两套服务；无法从前端确认是否扣额度，因此 `webcafe-forum.mjs ask` 默认 dry-run，显式 `--send` 才真发，仅限特殊指定用途。

## 五、常用命令与写脚本防坑

```bash
cd rankup/scripts
node webcafe-forum.mjs get https://new.web.cafe/ask/bounty/fd0wrgx7fh     # 万能入口，自动路由
node webcafe-forum.mjs bounty fd0wrgx7fh --md --out out/fd0wrgx7fh.md     # 导出悬赏 Markdown
node webcafe-forum.mjs bounties --transport http                          # 免费抓元数据
node webcafe-forum.mjs whoami                                             # 查浏览器登录态
node webcafe-forum.mjs api /api/ask/home                                  # 通用 GET 逃生舱
```

- `--transport`：`auto`（默认，先 HTTP 降级才开浏览器）/ `http` / `browser`（走页内 `fetch` 自动带 HttpOnly Cookie，绝不抠 Cookie）。
- **防坑**：HTTP 请求必须带 `User-Agent`（否则返 HTML 错误页）；404 页返 3–52KB HTML 别按字节判成功；页内相对路径 `fetch` 前先 `ensureOrigin()` 防打到别的站；`opencli network --detail` 务必带 `--ttl 1` 避开 24h 缓存。
