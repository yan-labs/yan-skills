# Cloudflare · 部署

> 自建站（引擎站之外的回退路线）的部署。节号沿用原 [`cloudflare-stack.md`](../cloudflare-stack.md) §9。

## 9. 部署

默认用 Cloudflare 原生 Git 集成，不写部署用的 GitHub Actions workflow（Actions 免费额度用完会整批失败；跑测试、lint 的 workflow 不受限）。本地 `pnpm -C apps/<site> run deploy` 只作应急兜底；两条路径并存时以 Cloudflare 自动构建产生的 deployment 为准。没有「额度用完自动切换」的机制，不要向用户承诺。

### 段 3 建站部署必做清单

脚手架跑通、仓库建好后，以下步骤在段 3 内完成，不留到段 5：

1. 装 `@cloudflare/vite-plugin`（`pnpm -C apps/web add -D @cloudflare/vite-plugin`），在 `vite.config.ts` 里把 `cloudflare({ viteEnvironment: { name: "ssr" } })` 放在 `tanstackStart()` 之前。
2. 在 `apps/web/` 建 `wrangler.jsonc`，必填 `name`、`compatibility_date`、`nodejs_compat`、`main: "@tanstack/react-start/server-entry"`、`assets.binding`。
2b. 根 `package.json` 的 `pnpm.onlyBuiltDependencies` 加入 `workerd` 和 `unrs-resolver`。Workers Builds CI 默认禁 postinstall，缺了会让 workerd 二进制缺失、`dist/server/wrangler.json` 生不出来，deploy 报 entry-point not found。
4. 跑 `cf-builds-connect.mjs`（参数见 §9.1 表格），确认 trigger 已建、环境变量已写。GitHub App 首次装到 org/user 要浏览器 OAuth，之后全程脚本。
5. 触发并验证首次构建：Workers Builds 连接后不会自动构建，手动触发或 push 一个命中 watch paths 的提交，确认构建成功且线上可访问。

判据：push `main` 后 3–5 分钟内自动构建部署、线上响应更新；未达到则段 3 部署环节不算完成。

### 9.1 接入方式：Git 存储库连接 / Workers Builds

优先用脚本走 API，不开浏览器（判据见 [`discipline.md`](../discipline.md) 五「有 API/CLI 且有凭据就不开浏览器」）。只有 GitHub App 还没装到目标 org/user 时需要控制台：Workers & Pages → 项目 → Settings → 构建 → Git 存储库「连接」，授权必须用户本人点，安装时选 Only select repositories；装好后同一 org 下所有仓库都不用再开浏览器。

#### API 路线（Workers Builds，已验证 2026-09-10）

`node scripts/cf-builds-connect.mjs --help` 看参数；`--dry-run` 只打印将调用的端点与 payload（密钥隐去）。脚本按序调用：

1. `GET /accounts/{account_id}/workers/services/{worker}` 取 `default_environment.script_tag`。
2. `PUT /accounts/{account_id}/builds/repos/connections` 建仓库连接，得 `repo_connection_uuid`。需要 `provider_account_id`（GitHub org/user 的数字 id，不是登录名）；脚本用 `gh api orgs/<owner>` / `gh api users/<owner>` 猜，猜不出就对已接过的姊妹项目 `GET /accounts/{account_id}/builds/workers/{script_tag}/triggers` 抄 `repo_connection` 字段。
3. `POST /user/tokens` 建窄权限 build token：Workers Scripts Write、Account Settings Read、User Details Read；绑自定义域名（`custom_domain` / `route`）时加 Workers Routes Write，`resources` 限到那一个 zone。
4. `POST /accounts/{account_id}/builds/tokens` 把该 token 登记为 Worker 专属 build token，得 `build_token_uuid`。
5. `POST /accounts/{account_id}/builds/triggers` 建 trigger：`external_script_id`（script_tag）、`repo_connection_uuid`、`build_token_uuid`、`branch_includes`、`root_directory`、`build_command`、`deploy_command`、`path_includes`/`path_excludes`。
6. `PATCH /accounts/{account_id}/builds/triggers/{trigger_uuid}/environment_variables` 写 `NODE_VERSION`、`PNPM_VERSION`（对齐 `packageManager`）。

watch 排除（`--path-exclude`）：`.rankup/**`、`**/*.md`、`.claude/**`、`.design/**`。

权限组的坑：账号级（Workers Scripts Write / Account Settings Read / Workers Routes Write）在 `GET /accounts/{account_id}/tokens/permission_groups`；用户级（User Details Read）在 `GET /user/tokens/permission_groups`，两张表不通用，混查报「找不到权限组」。

Pages 项目（纯静态站）：

| 配置项 | 值 |
|---|---|
| Production branch | `main` |
| Root directory | 留空 |
| Build command | `pnpm install --frozen-lockfile && pnpm -C apps/<site> run build` |
| Build output directory | `apps/<site>/<outdir>` |
| 环境变量 | `NODE_VERSION`、`PNPM_VERSION` |
| Build watch paths | include `apps/<site>/*`、`apps/<site>/**/*`、`pnpm-lock.yaml` |

Workers Builds（TanStack Start / SSR）：

| 配置项 | 值 |
|---|---|
| Branch | `main` |
| Root directory | 留空 |
| Build command | `pnpm install --frozen-lockfile && pnpm -C apps/<site> run build` |
| Deploy command | `pnpm -C apps/<site> exec wrangler deploy --config dist/server/wrangler.json` |
| 环境变量 | `NODE_VERSION`、`PNPM_VERSION` |
| Build watch paths | include `apps/<site>/*`、`apps/<site>/**/*`、`packages/**`、`pnpm-lock.yaml` |

deploy_command 必须指向 vite build 生成的配置：`@cloudflare/vite-plugin` 在 `vite build` 时生成 `apps/<site>/dist/server/wrangler.json`（含 `"main":"index.js"`、`"no_bundle":true`）。源 `wrangler.jsonc` 的 `main` 是虚拟路径，CI 里 wrangler 解析不了，报 `entry-point file not found`；本地 `wrangler dev` 能跑是因为 vite plugin 做了 redirect。

Git 集成不会自动补齐收尾：冒烟测试与回滚按项目流程配置（控制台 Rollback 或 `wrangler rollback`）。IndexNow 的 Workers Builds 部署命令接法见 [搜索平台发布流程](../search-platforms.md#挂进发布流程这一节是规则不是建议)。

#### 9.1.1 实测注意（2026-09-06）

- Pages 连接后立即自动构建（约 50 秒）；Workers Builds 连接后不自动构建（约 58 秒/次），需一次命中 watch paths 的 push，或 `POST /accounts/{account_id}/builds/triggers/{trigger_uuid}/builds` 手动触发。Pages 里被 watch paths 排除的 commit 显示 skipped，属正常。
- 控制台路径：部署列表 `/workers/services/view/<worker>/production/deployments`；构建历史 `/workers/services/view/<worker>/production/builds`；单次构建详情页有「重试构建」按钮。
- 构建状态 API：按 worker 列构建 `/accounts/<id>/builds/workers/<worker>/builds` 始终返回空数组（已知问题）；单次构建可用：`GET /accounts/<id>/builds/builds/<build_uuid>`（status/build_outcome）与 `.../logs`，build_uuid 来自手动触发或 webhook 响应。trigger 配置可 `PATCH /accounts/<id>/builds/triggers/<trigger_uuid>` 改 deploy_command、build_command 等，无需重建。
- 幽灵依赖：apps/web 直接 import 只在 packages/ui 声明的包（如 `sonner`），本地能过、CI 的 `pnpm install --frozen-lockfile` 后解析失败。接入前在 `mktemp -d` 里干净克隆验证 `git clone --depth 1` + `pnpm install --frozen-lockfile` + `pnpm -C apps/<site> run build`，所有直接 import 的包都要在本包 package.json 声明。
- skipped 的真实原因（2026-09-07 用 API 确认）：Pages watch paths 里单独的 `apps/<site>/**` 不命中该目录下一级文件，commit 被判为不在范围而 skipped；改成 `apps/<site>/*` + `apps/<site>/**/*` 后重试即可。手动 `wrangler deploy` 与 Git 自动构建各生成独立 deployment，并存时以后完成的为准，不会让对方 skipped。Pages API 可改 watch paths（`source.config.path_includes`）与重试（`deployments/<id>/retry`）。
- 查状态用 wrangler：Pages 用 `pnpm -C apps/<site> exec wrangler pages deployment list --project-name <项目>`，Source 列是 commit hash 的是 Git 自动构建，Idle 表示排队、Active 表示当前生产。Workers Builds 没有对应命令，`wrangler deployments list` 只看版本与时间，构建成败看控制台构建历史。
- GitHub App 接入后，仓库 Settings → Webhooks 里看不到条目，属正常。

### 9.2 应急兜底：本地 `wrangler deploy`

只在 Git 集成不可用时用：检查工作树和精确提交 → 类型检查、测试、生产构建 → 执行或确认目标环境 D1 迁移 → 用 Wrangler 部署明确环境 → 记录 Worker 版本/部署 ID、时间、Git SHA、URL → 等部署进入可服务状态 → 做 [cloudflare-stack.md](../cloudflare-stack.md) §10 的线上验证。

Wrangler 报「上传成功」不证明 custom domain、生效版本、bindings 或业务路径正常。
