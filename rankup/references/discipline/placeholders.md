# 纪律十四：占位红线（全文）

> 入口在 [`discipline.md`](../discipline.md) 十四，那里只留一句规则；本文件是全文。

**任何页面不得出现占位链接、占位文案、占位图片、占位联系方式、占位法律页。** Google 会把这种页面判成垃圾站，后面的 SEO 全白做。处置原则：宁可整块删掉，不留占位；内容没准备好就不渲染缺内容的区块，不写占位等以后回填（占位一旦上线就没人回来补）。

红线开发期一直有，实际漏法是上线时没人复核。因此本条同时是段 3（开发期自查）、段 4（上线前 review，逐 URL 复查）、段 5（放开索引前重跑）三处闸门的判据来源，任何一处过不了都不许放行到下一段。

### 占位的五个类型

1. **占位链接**：`href="#"`、`href="javascript:void(0)"`（或任何 `javascript:void` 变体）、指向 `example.com` / `example.org` / `example.net` 的链接、指向站内不存在页面（404）的 `href`、锚文本或链接目标违反[二十一](../discipline.md#二十一禁止建设中内容与功能区域)的空壳、社交图标 `href="#"`（图标位摆在那但没有真实主页）。
2. **占位文案**：lorem ipsum、`FIXME` 标记（建设中类文案见[二十一](../discipline.md#二十一禁止建设中内容与功能区域)）、"Your text here"、单独出现的 "Lorem"、方括号模板变量（如 `[Company]`、`[Product Name]`、`[Your Name]`、`[Address]`）、违反二十一的空壳文案、未替换的模板变量（如 `{{title}}`、`{{company_name}}`）。
3. **占位图片**：`placehold.co`、`via.placeholder.com`、`picsum.photos`、`dummyimage.com` 这类占位图床、文件名含 `placeholder` 的图片、空 `src`（`src=""`）、缺图导致显示浏览器默认破图标。
4. **占位联系方式**：`your@email.com` 这类模板邮箱、`+1 234 567` / `+1 234 567 8900` 这类模板电话号码。
5. **占位法律页**：隐私政策 / 服务条款里残留脚手架或模板自带的公司名、地址、示例条款，没有替换成本项目真实信息。

### 检测方法：grep 正则（线上 HTML 与源码都能用）

```bash
# 占位链接
grep -noE 'href\s*=\s*"#"|href\s*=\s*"javascript:void\(0?\)?"|href\s*=\s*"[^"]*example\.(com|org|net)[^"]*"' <file-or-html>

# 占位文案
grep -noiE 'lorem ipsum|\bFIXME\b|your text here' <file-or-html>
# 建设中类文案用二十一的渲染产物检查器，不对裸源码套词表
grep -noE '\[(Company|Company Name|Product|Product Name|Your Name|Address)\]|\{\{\s*[a-zA-Z_.]+\s*\}\}' <file-or-html>

# 占位图片
grep -noiE 'placehold\.co|via\.placeholder\.com|picsum\.photos|dummyimage\.com' <file-or-html>
grep -noE 'src\s*=\s*"[^"]*placeholder[^"]*\.(png|jpg|jpeg|svg|webp)"|src\s*=\s*""' <file-or-html>

# 占位联系方式
grep -noiE 'your@email\.com|\+1[\s.-]*234[\s.-]*567([\s.-]*8?9?0?0?)?' <file-or-html>
```

源码：在项目根目录 `grep -rn` 逐条匹配（排除 `node_modules`、构建产物）。线上 HTML：按 sitemap 逐 URL `curl` 下来再跑同一批正则，不能只抽查首页，没人改的往往是流量最小、最容易被跳过的那一页。
`scripts/seo-audit.mjs` 已把这批正则内置为每页 issues 里的 `PLACEHOLDER_*` 系列 code（见脚本内 `analyzePlaceholders`），跑 `--sitemap` 时自动逐页命中；命中即这一页有占位，不看分级、不看阈值。
上线前闸门（段 4）与放开索引前复查（段 5）按 sitemap 全站扫一遍，口径在 [`checklists.md`](../checklists.md)。
