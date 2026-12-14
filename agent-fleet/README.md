# agent-fleet — 通用多模型子任务执行工具

任务名额分为轻量池（Gemini/copy/bulk、Haiku、JEV，另兼容历史 Luna 记录，默认 10）和编码池（其他模型，默认 4），分别排队；只读任务不占名额。`FLEET_LIGHT_CAPACITY` / `FLEET_CODE_CAPACITY` 可分别调整，`FLEET_SLOT_CAPACITY` 覆盖为全局总名额。

`launchd/dev.agent-fleet.watch.plist` 是模板：安装前将 `/ABSOLUTE/PATH/TO/yan-skills` 和 `/ABSOLUTE/PATH/TO/.agent-fleet` 替换为本机绝对路径；自定义 LaunchAgent 标签可通过 `FLEET_WATCH_LABEL` 指定（默认 `dev.agent-fleet.watch`）。远端执行机与本机路径配置示例见 `mini.example.json`（复制到 `~/.agent-fleet/mini.json` 后填写，或用 `FLEET_MINI_*` / `FLEET_DEPLOY_SOURCE` 覆盖，详见 `.env.example`）。Mini 同步用 `git archive HEAD` 解包到临时目录再 `rsync -a` 覆盖远端仓库目录，保留未跟踪配置与依赖。

detach 启动握手默认 120 秒（`FLEET_DETACH_START_TIMEOUT_MS` 可调）；超时后回读同 PID 的持久 ready 回执，监督器存活时继续等回执，不误报失败或重发。排队槽位探测采取带抖动退避（最长约 4.25 秒），满槽时不扫描旧记录。PID 记录以临时文件原子替换；损坏记录报错带文件路径。Mini 通道预检单次最多 60 秒（传输等待 75 秒），超时自动重试一次，两次超时报「Mini 环境检查超时（负载高）」，不等同通道不可用。

### 槽位锁切换

每个本机 runs 目录独立切换。`.queue-lock` 缺失或为目录时仍走旧协议，新旧 writer 均回收死 owner；启用文件锁安排在维护窗口：

1. 暂停该 runs 的新派单、定时启动、重派和自动拉起，保留 say、唤醒和完成通道，等 queued、running、parked、waiting 自然结束。
2. 核对 runs 中 queue、run 和 pid 记录，用 PID 与命令行核实 supervisor、前台执行器及子进程均已退出，再查进程表排除未登记的 fleet 启动器、监督器、等待者、旧 runtime 与源码副本。
3. 保持入口关闭并将所有入口切到新版本；若遗留锁目录且确认无存活 writer，将其移出 runs 留证；以独占方式创建 0600 普通文件：`python3 -c 'import os,sys; os.close(os.open(sys.argv[1], os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))' "$runs/.queue-lock"`，目标已存在则停止核对。新 writer 对该文件取内核 flock，退出后自动解锁。
4. 恢复入口。运行期间保留同一文件和 inode；回退同样先冻结排空再移走文件、切回旧入口。适用于支持 flock 的本机文件系统。

## 快速开始

```bash
ln -sf $AGENT_FLEET_DIR/bin/fleet ~/.local/bin/fleet
fleet-go new fix --to gemini --model apily-neon --xhigh --auth local --write /path/to/project --goal "修复问题" --body task.md --dry-run
fleet team  # 五产品能力、顺位链与可用性；只显示存在性/登录状态
```

**原则：派单工具不设拦截，问题在执行中就地修。** 现行完整分工与选人顺位以 `~/.agent-fleet/README.md`「派单分工」为唯一真源（CLI 速查见 [Skill](skill/SKILL.md) 与 [执行者与选人](skill/references/executors.md)）。

| 让谁做 | 适合什么 | 命令示例 | 说明 |
|---|---|---|---|
| `gemini`（主力） | 编码、修复、文案、调研、skill 与规则主力走 **Apily Neon**（`--model apily-neon --xhigh`）；不点名省略 `--to` 自动选 `agy`（并发 20、20 分钟无输出空闲超时），没额度落 Neon；要 Claude 模型用 `--model agy-sonnet` / `agy-opus`；批量 `--bulk` | `fleet-go new fix --to gemini --model apily-neon --xhigh --auth local --goal "修复问题" --body task.md` | `apily` 通道独立于 `gemini-sub`；省略 `--to` 自动按 `agy → apily-neon --xhigh` 选人 |
| `gpt`（Codex 省着用） | **只派独立复核、复盘、方向判断，不派编程** | `fleet-go new rv-fix --for fix --to gpt --auth review --action 只读 --goal "独立复核改动" --body task.md` | 不进自动选人顺位；显式 `--to gpt` 默认最新 Astra `high`（缓存不可用时 `gpt-6.3-astra`），`--terra` 为 `xhigh`、`--sol` 为 `high` |
| `claude` | UI 设计与实现（MacBook 子代理）、重大决策辅助（Fable/Opus） | `fleet-go new check --to claude --tier sonnet --goal "实现页面" --body task.md` | Fable/Opus 不做独立复核 |
| `grok` | 图片、视频（生成、搜索）、X 平台与社媒调研 | `fleet-go new trend --to grok --goal "整理 X 热点" --body task.md` | — |
| `jev` | 分类、选择、打分等结构化判断 | `fleet-go new decide --to jev --goal "按正文判据分类" --body task.md` | — |

GPT 与 Gemini 均可用 `--low`/`--high`/`--xhigh` 覆盖思考档（`agy` 与自动兜底的 `apily-neon` 均默认 `xhigh`）。`brief.md` 可直接写成任务文本，默认当前目录、不限轮数、安静模式（`--verbose` 显示进度）。

`fleet copy` 默认走 `agy` 订阅，`fleet copy --model apily-copy` 与 `fleet bulk --model apily-bulk` 显式走 Apily（Kollab 只作最后备用）；`fleet copy` 及 `apily-copy`/`apily-flash` 自动前置 [文案语气规范](skill/references/copy-voice.md) 的 Paste-ready block（纯机械改写用 `--no-voice` 跳过）。brief 仍须提供事实清单、禁止项与输出格式。

## 失败上报与路由分工指针

失败上报给派单方：verdict 为 `fail`，结果文件与简报记录执行者、档位、脱敏错误摘要、源头结构化 `failureSignal`（口径见 [账本与失败分类](skill/references/ledger.md#核心字段v2兼容-v1)）、已完成步骤、产物与 dirty 状态；不扫模型正文猜测失败原因，也不擅自更换执行者。

现行分工、拒做升级与复核口径统一以 `~/.agent-fleet/README.md`「派单分工」为唯一真源。Codex 周用量取最新 rollout 的 `rate_limits.primary`（`window_minutes=10080`）的 `used_percent`，额度状态以调遣令（`fleet-go order show`）为准。

## xAI Grok Build CLI

```bash
fleet grok-cli brief.md --cwd /path/to/project --name demo-grok --report /tmp/demo-grok.md
fleet grok-cli brief.md --review --cwd /path/to/project
fleet-go new demo-grok --to grok --auth local --goal "调研 X 社区评价" --body brief.md --dry-run
```

`grok-cli` 与 `fleet grok` 共用本机 xAI CLI：先 `grok login --oauth`，默认取 `grok models`（`--model` 覆盖）。runner 解析 streaming-json 并保存 sessionId、stopReason 与 usage；非 `end_turn`（尤其 `cancelled`）判 fail，无明确结论判 suspect。写任务和 review 均自动批准，review 只读靠 brief 约定。支持 `fleet say` / `fleet-go amend --say` / `fleet resume` 续跑；代理变量 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`（含小写）原样透传。默认禁止子代理，详见 [Grok CLI](skill/references/grok-cli.md)。

## 默认独立运行：跨会话接续

```bash
fleet code brief.md --cwd /path/to/project --name demo --report /tmp/demo.md
fleet copy brief.md  # grok / bulk / gpt / run / run-many 同样默认独立运行
fleet code brief.md --no-wait  # 就绪后立即返回 runId 和文件路径
fleet code brief.md --attach   # 前台行为，随派发者进程组结束
fleet status --running --json
fleet status --json --full     # 完整执行器详情（默认仅控制状态与未答计数）
fleet wait demo                # 也支持完整 runId、唯一前缀、latest
fleet tail demo --follow
fleet stop latest
```

任务默认由独立监督进程承载，launcher 阻塞到终态并按 verdict 退出（`--detach` 为默认兼容别名，`--no-wait` 立即返回）。关闭终端、退出会话或杀 launcher 不影响任务；命令不加 `&` / `nohup` / `disown`（Claude Code 派单写法见 [Skill「派单与验收」](skill/SKILL.md#派单与验收)）。检测到父进程变化时会在 status 标 `⚠ detached-launch`（`launchDetached: true`），任务继续执行，不杀掉重派。

新会话先 `fleet status --running`，用 `fleet wait --any <id>...` 等终态或未答信号，不重派；`fleet asks --pending` 列未答信号。`status` 默认列全部非终态及近 24 小时终态（`--name` / `--brief-path` 按目标过滤，扫描复用终态索引，上限受 `FLEET_STATUS_TIMEOUT_SECONDS` 默认 60 秒控制）。`--name` / `--report` 未传时从 brief 抬头与 `REPORT:` 提取。

Claude 官方通道（`haiku`/`sonnet`/`opus`）使用用户级 `sk-ant-usr-…` 时，需在 `.env` 配置 `ANTHROPIC_WORKSPACE_ID`（`wrkspc_` 开头，经 `headerEnvs` 转为 `ANTHROPIC_CUSTOM_HEADERS` 的 `anthropic-workspace-id` 头），缺变量直接报错。

状态保存在 `~/.agent-fleet/runs/<runId>.json`（旧 run/job 与已回执延迟信件自动归档至 `~/.agent-fleet/runs-archive-YYYY-MM-DD/`，见 [归档与防再堆积](skill/references/operations.md#归档与防再堆积)），原子更新监督/执行 PID、每 30 秒心跳、产物路径与简报。PID 死亡（或命令行已变）或心跳超 90 秒判 `abnormal`；监督与执行进程均已退出时，`status`/`wait`/`stop` 自动补写终态（`failed` + `abnormalExit: true`，stop 记 `stopped`）。监督进程忽略未带停止请求的 `SIGTERM`/`SIGINT`，停单须用 `fleet stop`。`wait` 采用单文件 `fs.watch` + 2s/5s 降频兜底（见 [运行态轮询与连接复用](skill/references/operations.md#运行态轮询与连接复用)）。`wait`/`tail` 的 `latest` 取当前目录最近任务（含终态）；`stop`/`say`/`resume` 的 `latest` 取当前目录最近存活任务。

Codex 后端优先独立 stdio `codex app-server`（支持同轮 `turn/steer`），失败退回 `codex exec` / `exec resume`；两者均以 `danger-full-access` 运行，review 只读靠 brief 约定；任务结束后自动归档 app-server 线程（后台补扫 `node bin/fleet-archive-sweep.mjs`，`FLEET_NO_ARCHIVE_SWEEP=1` 可关）。报告必需节或明确产物缺失时自动续做（连续两轮无实质提交/产物变化停手标 `needs-review`，review 与文档单不自动续做，`--no-continue` / `FLEET_NO_CONTINUE=1` 可关）。详见 [Codex 执行器与 review](skill/references/codex-coding.md)。macOS 沿用 `caffeinate` 防空闲睡眠；重启或合盖强制休眠不提供重启恢复。

## Kollab 多模态与网关模型

文字 Agent 默认走 Apily，Kollab 多模态走 `fleet media`（认证优先 `KOLLAB_API_KEY` / `KOLLAB_STANDALONE_API_KEY`，其次 `KOLLAB_API_TOKEN` 或 `kollab login`；连 TEST 须显式设 `KOLLAB_API_URL`）：

```bash
fleet media list
fleet media models --source openrouter --search vision
fleet media run generate_image --model <fleet media list 中的 id> --prompt "一只猫" --out ./fleet-media
fleet media run edit_image --model <id> --prompt "修改背景" --input-json '{"image_refs":[{"artifact_id":"<id>"}]}'
```

能力清单以 `fleet media list` 实时输出为准，用法见 [多模态用法](skill/references/media.md)。`fleet media run` 默认输出到 `./fleet-media/`，无媒体文件时写 `result.json`。

### 工作原理与支持模型

SDK 路由（Apily、DeepSeek、Moonshot 等）通过 [Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk-typescript) 将请求重定向到兼容 Anthropic Messages 协议的端点（`ANTHROPIC_BASE_URL` + 鉴权环境变量），以 `bypassPermissions` 本地运行完整多轮工具调用。全部接入参数在 [`models.config.json`](./models.config.json)：

| 友好名字 | 上游 | 接入方式 | 说明 |
|---|---|---|---|
| `apily-neon` / `apily-copy` / `apily-bulk` / `apily-research` / `apily-gpt-sol` / `apily-deepseek` | Apily | `https://app.apily.ai`，Anthropic Messages | Neon、Neon、3.8 Flash、Grok 4.7、GPT 6 Sol、DeepSeek V4.1 Flash；密钥只从 `~/.config/agent-fleet/apily.env` 读取；`apily-argon` 兼容走 Neon |
| `deepseek-v4-pro` / `deepseek-v4.1-flash` | DeepSeek | `https://api.deepseek.com/anthropic`，`x-api-key` | 官方 Anthropic 兼容端点 |
| `kimi` | Moonshot(Kimi) | `https://api.moonshot.cn/anthropic`（国际站 `.ai`），`Bearer` | 官方 Anthropic 兼容端点 |
| `gemini` | 自备网关 | 留空（无官方 Anthropic 兼容端点） | 填写自建转换代理前直接报错，不静默转发 |
| `kollab-gateway-*` | Kollab | 历史显式路由 | 留供旧任务兼容，不参与新任务默认选人 |
| `jev` | Typesafe (System One) | `https://api.typesafe.ai/v1/systemone`，`protocol: "typesafe-systemone"` | 结构化决策 API，**不支持 `run`/`run-many`**，走 `judge` 子命令 |

### JEV / `judge` 子命令（结构化决策）

[Typesafe JEV / System One](https://docs.typesafe.ai/) 是结构化决策 API，不生成自然语言、不写代码、不做多轮工具调用；给定 `state`（纯文本或 `.json`）和类型化 `questions`（`noul` 是否概率、`choice` 多选一、`score` 打分），返回校准后的结构化结果。因协议不兼容 Anthropic Messages，`run --model jev` 会在发请求前直接拒绝，须走独立子命令 `src/judge-task.mjs`：

```bash
node bin/agent-fleet.mjs judge --model jev --state-file state.txt --questions-file questions.json --json
```

适用预定义分类、路由、打分、二元判断与「下一步选哪个候选」决策节点；不适用于开放式写作、编码、多轮工具调用、图片理解或长会话摘要。注意：JEV 按字面判断，`noul` 的 `0.5` 表示不确定而非中等，细节见 [结构化判断（JEV）](skill/references/judge.md)。

### 网关条目能力参考

现行分工唯一真源见 `~/.agent-fleet/README.md`「派单分工」；下表仅作各网关条目能力速查：

| 任务类型 | 推荐通道 / 条目 | 说明 |
|---|---|---|
| 编码 / 修复 / 补测试 / 调研 | `apily-neon`（`--to gemini --model apily-neon --xhigh`） | 主力编码与调研通道；Codex 只派独立复核、复盘、方向判断 |
| 文案 / 翻译 / Skill 与规则 | `apily-neon`（或省 `--to` 走 `agy`）；批量可用 `apily-bulk` | 不用 Carbon，不直连 `gemini-api-neon` |
| 自动化流程判断 / 路由节点 | `jev`（走 `judge` 子命令） | 极便宜、输出结构化、无裸 tool-call 控制 token |
| 多轮工具调用容错要求高的任务 | 避免 Kimi/DeepSeek/Qwen 家族，走主力编码通道（`apily-neon`） | 这几个家族可能把裸 tool-call 控制 token（如 `<minimax:tool_call>`、`<|tool_calls_section_begin|>`）当普通文本吐出造成假成功；出现即判失败 |

## 安装、配置与测试

```bash
cd agent-fleet
pnpm install --frozen-lockfile --ignore-workspace
cp .env.example .env  # 填入自有 key（.env 已在 .gitignore 中）
node bin/agent-fleet.mjs list-models  # 只显示 present/missing，绝不打印密钥
```

依赖安装与升级一律用 `pnpm`（`pnpm run check-sdk`、`pnpm test:quick`、`pnpm test`），运行时版本基线与测试分级见 [操作细则](skill/references/operations.md#修改-agent-fleet-后怎么测试)。本地假上游冒烟（`pnpm run smoke-test`）与安全回归（`pnpm run security-test`）均无需真实密钥。Apily 路由密钥放在 0600 权限的 `~/.config/agent-fleet/apily.env`。

## 底层 CLI 用法

```bash
# 单任务与批量并发（Promise.allSettled）
agent-fleet run --model <友好名字> --prompt "<任务描述>" [--cwd <目录>] [--json]
agent-fleet run-many --config batch.json [--json]

# 状态、插话、停单与续跑（状态存于 ~/.agent-fleet/runs/）
agent-fleet status
agent-fleet say latest "改变计划：写到 step5 就停"
agent-fleet stop latest --grace 20
agent-fleet resume <run-id> "接着把剩下的做完"
agent-fleet resume <旧run-id> --handoff  # 同名新单在跑时只取旧会话交接
```

- `stop` 先投递收尾请求，宽限期后 `query.interrupt()` 再按 `pid.json` 校验 `ps` 命令行精准终止该进程树（绝不 `pkill`/`killall`），结果标 `verdict=stopped`。
- **常用选项**：`--max-turns <n>`（默认不设上限）、`--verbose`、`--system-prompt <text>`（追加在默认执行者提示之后）、`--models-config <path>`、`--json`（默认简报，`--full` 输出全文）、`--brief-lines <n>`、`--expect-changes`（零改动判 `suspect`）、`--judge`（进程内调 JEV 核验）。
- **`maxOutputTokens`**：`models.config.json` 可选正整数，映射为 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`（Apily Neon/Flash 用 64000，Carbon 用 32000）。SDK 输出超限且已有会话时至多原会话续一次要求分段，不换提供方。
- **自定义请求头**：`models.config.json` 只写 `headerEnvs` 环境变量名指针（禁止字面量 `headers`、换行符及覆盖 `x-api-key`/`Authorization`），真实值只放 `.env`。
- **子 agent 模型映射**：在 `models.config.json` 配置可选 `subagentModel` 后，`src/isolated-env.mjs` 设置 `CLAUDE_CODE_SUBAGENT_MODEL=sonnet` 与 `ANTHROPIC_DEFAULT_SONNET_MODEL=<subagentModel>`，避免第三方模型 ID 触发本地 `unrecognized_model` 校验失败；该映射同样受不可信目录隔离保护。
- **默认执行者系统提示**：`src/run-task.mjs` 通过 `preset+append` 追加执行约束（直接完成、禁止递归调用 `agent-fleet`、禁止调用 `Agent`/`Task`、不杀非自启进程）。

## 安全边界

review 的只读是 brief 约定而非沙箱：项目文件保持原样，允许联网、跑测试和脚本，只在自己的 `mktemp -d` 目录建删文件。Codex 普通/review 均用 `danger-full-access`，SDK 通道均用 `bypassPermissions`，Grok 均用 `--always-approve`。各执行器保留宿主代理环境变量（Node 开启 `NODE_USE_ENV_PROXY=1`）；原有 git dirty 只作产物提示。

### 信任模型与目录隔离

核心规则：**请求地址、凭据和额外请求头的唯一真相源是操作者自己的 `models.config.json` + `.env`**，任何其他来源无权篡改：

| 不可信来源 | 风险 | 防护机制 |
|---|---|---|
| 继承的宿主环境变量 | 宿主 OAuth 或 `ANTHROPIC_CUSTOM_HEADERS` 随请求外发给第三方地址 | `src/isolated-env.mjs` 整族剥离 `ANTHROPIC_*` / `CLAUDE_*` / `APILY_*`，只叠回本次任务所需变量 |
| `--cwd` 目标目录配置 | 目录内 `.claude/settings.json` 用 `env.ANTHROPIC_BASE_URL` 劫持密钥或用 `hooks` 启动即执行任意命令 | 默认 `settingSources: []` 完全忽略项目配置与 `.mcp.json`（`strictMcpConfig`），仅在 stderr 提示忽略；路由钉死在 flag 层 |

仅需加载自有仓库行为配置（如清理周期）时，可设白名单 `AGENT_FLEET_TRUSTED_CWDS=/绝对路径/仓库一:/绝对路径/仓库二`（按 realpath 边界匹配），命中后仍过滤 `hooks`、`statusLine`、插件、`env`、凭据 helper 与登录设置，不传工具权限或沙箱配置。

SDK 运行时将 `CLAUDE_CONFIG_DIR` 指向 `~/.agent-fleet/claude-config/`，不污染 `~/.claude/`，并关闭遥测/更新/GrowthBook（`DISABLE_TELEMETRY`/`DISABLE_UPDATES`/`DISABLE_GROWTHBOOK`/`DO_NOT_TRACK`），经网络抓包确认无外发至 Anthropic 或遥测域名的流量。`models.config.json` 禁止写字面量 `apiKey`/`headers`，`.env` 被 `.gitignore` 排除。

### 剩余风险

`bypassPermissions` 自主 Agent 仍会执行目录内的指令与命令，因此**不适合处理完全不可信的目录**（恶意 `CLAUDE.md` 可通过 prompt injection 诱导读发凭据，可选白名单的字段过滤仍是黑名单）：不可信目录应放进容器或一次性虚拟机运行，`--cwd` 始终指向具体项目目录而非 `~`。

## fleet-go、OpenAI API 与状态保护

- **快速派单**：`fleet-go new fix-card --to gemini --model apily-neon --xhigh --auth local --goal "修复窄屏卡片溢出" --write /path/to/project --body task.md` 自动拼装标准块（`skill/templates/blocks/`）、脱敏、写 brief 并启动；`--dry-run` 只预览，`--no-launch` 只落盘。修订用 `fleet-go amend <名> "<完整最新口径>" --say`，清理用 `fleet-go clean --older-than 7d [--dry-run]`；详规见 [fleet-go 派单参考](skill/references/fleet-go.md#无拦截原则与脱敏)。
- **OpenAI API 通道（仅点名用）**：`fleet openai brief.md` 或 `fleet-go new <名> --to openai ...` 经本机协议适配复用 SDK 工具与上游 Responses API（默认 `sol`，凭据 `OPENAI_CREDIT_API_KEY` 放 `.env` 0600），不占 Codex 额度，详见 [OpenAI API 入口与适配层](skill/references/openai-bridge.md)。
- **状态查询保护**：`fleet status` 与 Node CLI 共用 runs 目录扫描锁，普通查询复用 15 秒缓存（锁竞争最多等 2 秒，忙时返回同条件缓存并标 `statusCachedAt`）；`--fresh` 或无缓存必须完成新扫描。查询超时由 `FLEET_STATUS_TIMEOUT_SECONDS`（默认 60 秒）与 `FLEET_WATCH_TIMEOUT_SECONDS`（默认 95 秒）约束，超时回收专属进程组。
- **文件等待**：`fleet park --until file:<路径> --say "醒来核对报告"` 等待文件出现（相对路径按任务工作目录解析），醒后仍须核对内容与终态。
