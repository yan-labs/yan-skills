# 设计组件库参考站：搭架子之外的视觉层

设计与样张先按[建设中红线](discipline.md#二十一禁止建设中内容与功能区域)剔除待上线卡片与入口，设计说明同查，再交实现。

脚手架（`shadcn init --preset …`）解决项目结构，`components/ui/` 解决基础控件，但页面级视觉设计（Hero 怎么排、动画怎么做、landing page 用什么布局）两者都不管。下面这批外部站是真人设计工程师做的现成案例，做页面设计时先翻一遍，找到合适的再适配进项目，而不是凭空画。

设计任务一律先走 `/design` 并逐字带上获奖标准 prompt，见 [`lifecycle/stage-3-build.md`](lifecycle/stage-3-build.md) 硬规则「设计一律走 `/design`」；本文件只提供参考案例。

阅读约定：
1. 这些是参考，不是依赖：不 `npm install` 它们的包，不整段复制源码；理解设计思路后用项目自己的 shadcn 组件库和技术栈重新实现。提供可直接粘贴 prompt 的站（如 21st.dev）可直接用，产出代码仍须符合项目组件规范。
2. 浏览有目的：带着具体页面需求去搜分类（Hero / Footer / Background / Card / Navigation / Pricing），看 3–5 个案例就够，不扫整个库。
3. 收录新站时写清它和已有站的差异覆盖，不堆功能相同的站。

---

## 收录站

### 21st.dev

| | |
|---|---|
| **地址** | https://21st.dev |
| **定位** | React + shadcn 生态的社区组件库，12000+ 组件、模板和主题 |
| **与项目技术栈的关系** | **直接兼容**——基于 shadcn，和我们的脚手架同一套生态 |
| **核心分类** | **Marketing blocks**（animated heroes、hero sections、shaders、liquid & metal effects、backgrounds、gradients、footers）<br>**UI components**（buttons、AI chats、cards & grids、galleries & 3D、navigation、sign-ins & widgets）<br>**Templates**（完整页面模板）<br>**Themes**（shadcn 主题变体） |
| **使用方式** | 组件以 prompt 形式分发——复制 prompt 粘贴到 Claude Code 即可生成适配当前项目主题的组件代码 |
| **什么时候去看** | 做 landing page、Hero 区、定价页、页脚、404 页、登录页等**页面级设计**时；需要动画、动效、渐变背景等视觉效果时；找不到设计灵感时 |
| **什么时候不要去** | 只需要基础 UI 控件（button、input、dialog）时——那些直接 `shadcn add` |
| **入口 URL** | 组件：`/community/components`；模板：`/community/templates`；主题：`/community/themes`；按分类：`/community/components/s/<分类>` |

### Libraries.dev

| | |
|---|---|
| **地址** | https://libraries.dev |
| **定位** | React 视觉特效库集合——5 个独立 npm 包（border-beam、thinking-orbs、liquid-gooey、metal-fx、img-fx），专注动效和着色器效果 |
| **与项目技术栈的关系** | **直接兼容**——React 18+，零运行时依赖（img-fx 除外需 three），MIT 开源；和 shadcn 组件库互不冲突，特效叠在组件上 |
| **核心分类** | **Border beam**（彩虹光圈沿边框跑动）<br>**Thinking orbs**（AI 接口的思考态加载球）<br>**Gooey**（液态融合变形效果）<br>**Liquid Metal**（实时铬金属环，按钮和图标用）<br>**Image generation**（WebGL 图片生成加载器） |
| **使用方式** | 每个库以 prompt 形式分发——复制 prompt 粘贴到 Claude Code / Cursor，agent 自动 `npm install` 并接入项目；Pro 版解锁 Studio 深度定制 |
| **什么时候去看** | 需要**动画特效、加载态、边框光效、液态/金属质感**等视觉点缀时；给 AI 功能做 thinking 状态指示时；想给按钮、卡片、图标加微交互时 |
| **什么时候不要去** | 需要页面级布局（Hero、定价页、页脚）时——那是 21st.dev 的覆盖范围；需要基础控件时——直接 `shadcn add` |
| **与 21st.dev 的差异** | 21st.dev = 组件和页面模板（广度），Libraries.dev = 动效和着色器特效（深度）；两者互补，不重叠 |
| **入口 URL** | 各库 playground：`/beam.html`、`/orbs.html`、`/gooey.html`、`/metal.html`、`/image.html`；使用说明：`/how-to-use.html` |

---

## 页面模式案例：多功能站信息架构

收录站（21st.dev、Libraries.dev）是可持续浏览、按分类挑组件的库；这里收录的是从真实产品站观察到的单一完整信息架构/交互模式，一次只收一个，用来解决「遇到这种具体场景该怎么设计」。

### 侧边栏做全站功能导航 + 首屏做成"工作台"

案例站 https://videocompress.ai（按浏览器语言自动重定向到本地化版本；英文路径 `/video-cutter` 与 `/zh-CN/video-cutter` 信息架构一致）。2026-09-15 用浏览器实测，覆盖首页、子页、本地化版，以及 1600×900、约 1024×768、375×812 三档视口。

- 模式：左侧常驻可折叠目录树侧边栏，列出全部功能分组（压缩、编辑、转换、AI 工具），当前页高亮，取代「功能塞进顶部 header 下拉」；右侧首屏直接是功能工作区（拖拽上传框 + Choose File），不是营销文案。
- 解决的问题：下拉菜单要点开才知道还有别的功能，侧栏常驻让一进站就看到「这个站还能做什么」，把流量导向站内其他功能页、降低跳出，适合一个域名下挂多个相关小工具的站。首屏是可立即使用的工作区而不是介绍页，转化路径更短。
- 不牺牲 SEO 内容：工作台之下仍是完整 landing 内容（How to Use 三步、6 张功能卖点卡片、使用场景、用户评价），与「每页正文要有密度」不冲突。
- 响应式：375×812 侧栏默认隐藏，header 只留汉堡按钮，点击后全高左侧抽屉（overlay，带暗色遮罩），内容与桌面一致；1600×900 侧栏常驻，「Collapse sidebar」可收成仅图标的窄 rail；约 1024×768 已退化成汉堡抽屉，切换断点只确认在 1024～1600px 之间。
- 适用边界：只适合一个域名下挂多个相关工具的站；单一功能工具站或纯内容站硬套会挤占首屏。
- 技术实现：shadcn/ui 现成 Sidebar 组件（`pnpm dlx shadcn@latest add sidebar`；`SidebarProvider > Sidebar(SidebarHeader / SidebarContent[SidebarGroup > SidebarMenu > SidebarMenuItem > SidebarMenuButton] / SidebarFooter)`），可折叠为图标，移动端内置切到 Sheet 抽屉，与实测行为吻合，不用手搓。

---

### 多功能工具站侧栏统一规范

以下是我们在多功能工具站实施并经用户确认的统一规范，不是上方案例站的观察结论。适用于一个域名承载多个相关工具、采用 shadcn Sidebar 工作台布局的站；具体实施和回归证据留在各项目 `.rankup/`。

| 项目 | 实施与验收要求 |
|---|---|
| 品牌与主页入口 | Logo + 站名放在侧栏顶部，复用网站原有品牌色，不统一强制蓝色；Logo 链接主页，不再增加重复的全局 Home / All tools 菜单。分类内的 All Image tools 等聚合入口可保留。 |
| 桌面与手机布局 | PC 隐藏独立顶部 header，移除其占位；手机保留 header，用它打开 Sheet。CSS 与 Sidebar 的 `use-mobile` 使用同一断点，默认 1024px，可按内容校准并共同修改；这是实施默认值，不是案例站的精确观测值。 |
| 展开与收起 | PC 展开态的收起控件在侧栏顶部、Logo 右侧同一行；收起为窄 rail 后，顶部保留展开图标，不要求同时显示完整 Logo + 站名。默认使用纯 PanelLeftClose / PanelLeftOpen 图标，不另起整行，也不依赖底部或悬浮入口。提供准确的 `aria-label` / `title`、键盘操作和足够的点击区域。 |
| 固定区与滚动区 | SidebarHeader / SidebarFooter 常驻，仅 SidebarContent 滚动；语言、主题等控件固定在底部。菜单弹层朝可见方向展开，不被容器裁剪；手机抽屉保持同样的分区与可达性。 |
| 目录与当前状态 | 当前页所属分组自动展开，叶子按实际路由精确高亮；手机点击链接后关闭抽屉。保留所有现有工具的真实链接，用工具清单与导航对账，不能只覆盖首页卡片或热门工具。 |
| 图标与样式稳定 | 首页、内页、硬刷新和 SPA 跳转的图标外盒与内部 SVG 尺度一致。通用 SVG 尺寸选择器不得递归覆盖嵌套品牌标记；图标自身显式指定尺寸类，避免 Button 默认样式缩放。关键 CSS 与完整 CSS 加载后的行为一致。 |
| 必做回归 | 覆盖 PC 展开、图标 rail、H5 抽屉及断点两侧；核对 Logo 回主页和无重复主页菜单；滚动目录时底部位置恒定；菜单可见、ESC 关闭与焦点返回正常。实走首页 → 工具页 → 首页，再直接打开工具页硬刷新，比较品牌和控件的外盒、内部 SVG 尺寸。 |

---

## 使用时机：什么场景触发浏览

| 场景 | 动作 |
|---|---|
| 用户要求做一个「好看的」「有设计感的」「精美的」页面 | 必须先浏览至少一个收录站的相关分类，找 2–3 个参考案例再动手 |
| 做 landing page / Hero / 定价页 / 关于页 | 建议浏览——这些页面的视觉质量直接影响转化 |
| 需要动画、动效、过渡效果、背景特效 | 建议浏览——特效类先看 Libraries.dev（border beam / orbs / gooey / metal），页面级动效看 21st.dev 的 animated heroes 和 shaders 分类 |
| 做内页、工具页、表单页等功能导向页面 | 不必浏览——用 shadcn 组件库即可 |
| 一个域名下有多个相关工具/功能，要设计导航结构 | 参考上方案例评估适用性；采用侧栏工作台时执行[侧栏统一规范](#多功能工具站侧栏统一规范)。单一功能站/内容站不适用 |

## 浏览流程

明确要做的页面与区块 → 去收录站对应分类按热度看前几个 → 选 2–3 个候选，截图或记组件名带回给用户确认方向 → 用项目技术栈适配实现。直接粘贴 prompt 产出的代码须检查：符合 `components/ui/` 目录结构、使用项目设计令牌（颜色、字体、间距）、无占位内容（红线）、响应式达标。

## 与现有规则的关系

- 不替代 shadcn 组件库红线：基础控件（下拉框、弹窗、日期选择、表格分页、Toast）
  仍然只准来自 `components/ui/` 或 `shadcn add`，这条不变。
- 不替代 `/imagegen`：页面里的图片素材（logo、og:image、配图）仍然用 imagegen 生成，
  组件库参考站解决的是**布局和交互设计**，不是图片素材。
- 不替代段 4 体检：参考外部组件做出来的页面，段 4 全套检测照跑。
