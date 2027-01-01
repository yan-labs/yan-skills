# agent-fleet — 通用多模型子任务执行工具

任务名额分为轻量池（Gemini/copy/bulk、Haiku、JEV，另兼容历史 Luna 记录，默认 10）和编码池（其他模型，默认 4），分别排队；只读任务不占名额。`FLEET_LIGHT_CAPACITY` / `FLEET_CODE_CAPACITY` 可分别调整，`FLEET_SLOT_CAPACITY` 覆盖为全局总名额。

Mini 的一分钟负载超过 60 时，新任务进入现有队列，负载降至 60 或以下自动继续。急单可在 `fleet-go new` 加 `--force-load` 跳过负载门槛，其他队列限制仍生效。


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
fleet-go new fix --auth local --write /path/to/project --goal "修复问题" --body task.md --dry-run
fleet team  # 查看通道及登录或配置状态
```

按 `~/.agent-fleet/README.md`「派单分工」选执行者。查 [Skill 派单流程](skill/SKILL.md) 与 [执行与运维细则](skill/references/operations.md)。点名执行者或模型时严格按点名执行（通道停用即报错退出、超并发只排队、绝不悄悄改派）；派单时打印「点名 X，实际 X」，台账与 `fleet ls` 展示真实渠道（`Apily 接口` / `agy 订阅` 等）。

GPT 与 Gemini 均可用 `--low`/`--high`/`--xhigh` 覆盖思考档（未点名模型时默认 `apily-neon --xhigh`，`apily` 停用或无额度时落到 `agy` 订阅；`agy` 默认 `high`，深度调研显式 `--xhigh`）。`brief.md` 可直接写成任务文本，默认当前目录、不限轮数、安静模式（`--verbose` 显示进度）。

`fleet copy` 默认走 `agy` 订阅；显式指定 `--model agy` 或 `--model agy-neon` 走 agy 订阅，显式指定 `--model apily-neon` 严格走 Apily 接口（停用直接报错，不落 agy）。`fleet-go new` 未点名 `--to`（及裸 `fleet code`）默认优先 `apily-neon --xhigh`（Apily 接口），`apily` 停用时落到 `agy` 订阅并说明原因。`fleet copy` 及带 `--type copy` 的文案任务自动前置 [文案语气规范](skill/references/copy-voice.md) 的 Paste-ready block（纯机械改写用 `--no-voice` 跳过）。brief 仍须提供事实清单、禁止项与输出格式。

## 失败上报

失败上报给派单方：verdict 为 `fail`，结果文件与简报记录执行者、档位、脱敏错误摘要、源头结构化 `failureSignal`、已完成步骤、产物与 dirty 状态；不扫模型正文猜测失败原因，也不擅自更换执行者。

Codex 周用量取最新 rollout 的 `rate_limits.primary`（`window_minutes=10080`）的 `used_percent`，额度状态以调遣令（`fleet-go order show`）为准。

## OpenCode 自建 DeepSeek

显式用 `fleet-go new <名称> --to opencode` 派发，模型固定为 `gpullm/deepseek`；不参与自动选人或改派。Mini 安装官方 `anomalyco/tap/opencode-v2`，按本机 OpenCode 配置设置 provider 与文件引用密钥。执行器用 `--standalone --auto`，关闭标准输入；`FLEET_OPENCODE_MAX_INFLIGHT=1` 限制并发，超过时原通道排队。模型机器将删除，因此从 2027-01-02 11:45（台北时间）起自动拒绝派单和启动，截止时间在执行器代码中。

## xAI Grok Build CLI

```bash
fleet grok-cli brief.md --cwd /path/to/project --name demo-grok --report /tmp/demo-grok.md
fleet grok-cli brief.md --review --cwd /path/to/project
fleet-go new demo-grok --to grok --auth local --goal "调研 X 社区评价" --body brief.md --dry-run
```

`grok-cli` 与 `fleet grok` 共用本机 xAI CLI：先 `grok login --oauth`，默认取 `grok models`（`--model` 覆盖）。runner 解析 streaming-json 并保存 sessionId、stopReason 与 usage；非 `end_turn`（尤其 `cancelled`）判 fail，无明确结论判 suspect。写任务和 review 均自动批准，review 只读靠 brief 约定。支持 `fleet say` / `fleet-go amend --say` / `fleet resume` 续跑；代理变量 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`（含小写）原样透传。默认禁止子代理。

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

任务默认由独立监督进程承载。直接 `fleet code` 时 launcher 阻塞到终态并按 verdict 退出。`fleet-go new` / `relaunch` 不带 `--no-wait` 时会加上 `--wake-on-ask`：终态或未答 ask 即返回（已用 `fleet say --ask` 答复、等任务恢复的不返回），并打印下一步命令。普通 `fleet resume` 不带 `--no-wait` 时同样在终态或未答 ask 返回；`fleet resume --handoff` 仍等到终态。自动换线和排队改道设 `FLEET_NO_WAKE_ON_ASK=1`，关闭这次提前返回，一直阻塞到新单结束。`--detach` 为默认兼容别名，`--no-wait` 立即返回。关闭终端、退出会话或杀 launcher 不影响任务；命令不加 `&` / `nohup` / `disown`（Claude Code 派单写法见 [Skill](skill/SKILL.md)）。检测到父进程变化时会在 status 标 `⚠ detached-launch`（`launchDetached: true`），任务继续执行，不杀掉重派。

新会话先用 `fleet ls` 查归属和待办，查已移入归档目录的历史时加 `--all`。用 `fleet claim <编号>` 认领待认领单。用 `fleet overtime` 查实际工作满 45/60 分钟仍在运行的会话。用 `fleet wait --line <业务线>` 或 `fleet wait --owner <会话> --follow` 持续接收未答提问与执行终态，处理后按输出重挂。`fleet asks --pending` 里 `status=awaiting-resume` 表示已答复、等任务恢复。`status` 默认列全部非终态及近 24 小时终态（`--name` / `--brief-path` 按目标过滤，扫描复用终态索引，上限受 `FLEET_STATUS_TIMEOUT_SECONDS` 默认 60 秒控制）。`--name` / `--report` 未传时从 brief 抬头与 `REPORT:` 提取。

Claude 官方通道（`haiku`/`sonnet`/`opus`）使用用户级 `sk-ant-usr-…` 时，需在 `.env` 配置 `ANTHROPIC_WORKSPACE_ID`（`wrkspc_` 开头，经 `headerEnvs` 转为 `ANTHROPIC_CUSTOM_HEADERS` 的 `anthropic-workspace-id` 头），缺变量直接报错。

状态保存在 `~/.agent-fleet/runs/<runId>.json`（旧 run/job 与已回执延迟信件自动归档至 `~/.agent-fleet/runs-archive-YYYY-MM-DD/`，见 [执行与运维细则](skill/references/operations.md)），原子更新监督/执行 PID、每 30 秒心跳、产物路径与简报。PID 死亡（或命令行已变）或心跳超 90 秒判 `abnormal`；监督与执行进程均已退出时，`status`/`wait`/`stop` 自动补写终态（`failed` + `abnormalExit: true`，stop 记 `stopped`）。监督进程忽略未带停止请求的 `SIGTERM`/`SIGINT`，停单须用 `fleet stop`。`wait` 采用单文件 `fs.watch` + 2s/5s 降频兜底。`wait`/`tail` 的 `latest` 取当前目录最近任务（含终态）；`stop`/`say`/`resume` 的 `latest` 取当前目录最近存活任务。

Codex 常规任务默认用 Terra high，复核用 Sol medium，复杂任务用 Sol high，设计可显式选 `--astra`。后端优先用 `codex app-server`，支持同轮 `turn/steer`，必要时退回 `codex exec` 或 `exec resume`。两种后端均以 `danger-full-access` 运行，复核的只读范围由 brief 约定。[Codex 档位与执行规则](skill/references/codex-coding.md)

任务结束后自动归档 app-server 线程。后台补扫由 `node bin/fleet-archive-sweep.mjs` 执行，可用 `FLEET_NO_ARCHIVE_SWEEP=1` 关闭。报告必需节或明确产物缺失时自动续做，连续两轮无实质提交或产物变化则标为 `needs-review`。复核与文档单免自动续做，其他任务可用 `--no-continue` 或 `FLEET_NO_CONTINUE=1` 关闭。macOS 用 `caffeinate` 防空闲睡眠，重启或合盖进入休眠后需要手动恢复。

## 多模态与网关模型

Kollab 多模态走 `fleet media`（认证优先 `KOLLAB_API_KEY` / `KOLLAB_STANDALONE_API_KEY`，其次 `KOLLAB_API_TOKEN` 或 `kollab login`；连 TEST 须显式设 `KOLLAB_API_URL`）：

```bash
fleet media list
fleet media models --source openrouter --search vision
fleet media run generate_image --model <fleet media list 中的 id> --prompt "一只猫" --out ./fleet-media
fleet media run edit_image --model <id> --prompt "修改背景" --input-json '{"image_refs":[{"artifact_id":"<id>"}]}'
```

能力清单以 `fleet media list` 实时输出为准。`fleet media run` 默认输出到 `./fleet-media/`，无媒体文件时写 `result.json`。

### 工作原理与支持模型

SDK 路由（Apily Neon、阿里云百炼、Claude、OpenAI 等）通过 [Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk-typescript) 将请求重定向到兼容 Anthropic Messages 协议的端点（`ANTHROPIC_BASE_URL` + 鉴权环境变量），以 `bypassPermissions` 本地运行完整多轮工具调用。全部接入参数在 [`models.config.json`](./models.config.json)：

| 友好名字 | 上游 | 接入方式 | 说明 |
|---|---|---|---|
| `apily-neon` | Apily | `https://app.apily.ai`，Anthropic Messages | `gemini-4-neon`；密钥只从 `~/.config/agent-fleet/apily.env` 读取 |
| `bailian-qwen4-max` / `bailian-deepseek-flash` | 阿里云百炼 | `https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic`，`x-api-key` | 点名使用（不进自动顺位），默认推理 `max`；密钥放 `.env` 的 `BAILIAN_API_KEY` |
| `gemini` | 自备网关 | 留空（无官方 Anthropic 兼容端点） | 填写自建转换代理前直接报错，不静默转发 |
| `jev` | Typesafe (System One) | `https://api.typesafe.ai/v1/systemone`，`protocol: "typesafe-systemone"` | 结构化决策 API，**不支持 `run`/`run-many`**，走 `judge` 子命令 |

### JEV / `judge` 子命令（结构化决策）

[Typesafe JEV / System One](https://docs.typesafe.ai/) 是结构化决策 API，不生成自然语言、不写代码、不做多轮工具调用；给定 `state`（纯文本或 `.json`）和类型化 `questions`（`noul` 是否概率、`choice` 多选一、`score` 打分），返回校准后的结构化结果。因协议不兼容 Anthropic Messages，`run --model jev` 会在发请求前直接拒绝，须走独立子命令 `src/judge-task.mjs`：

```bash
node bin/agent-fleet.mjs judge --model jev --state-file state.txt --questions-file questions.json --json
```

适用预定义分类、路由、打分、二元判断与「下一步选哪个候选」决策节点；不适用于开放式写作、编码、多轮工具调用、图片理解或长会话摘要。注意：JEV 按字面判断，`noul` 的 `0.5` 表示不确定而非中等。

DeepSeek 和 Qwen 可能把工具调用控制符当正文输出。出现这种输出时将该次工具调用判为失败。

## 安装、配置与测试

```bash
cd agent-fleet
pnpm install --frozen-lockfile --ignore-workspace
cp .env.example .env  # 填入自有 key（.env 已在 .gitignore 中）
node bin/agent-fleet.mjs list-models  # 只显示 present/missing，绝不打印密钥
```

依赖安装与升级一律用 `pnpm`（`pnpm run check-sdk`、`pnpm test:quick`、`pnpm test`），详见 [执行与运维细则](skill/references/operations.md)。本地假上游冒烟（`pnpm run smoke-test`）与安全回归（`pnpm run security-test`）均无需真实密钥。Apily 路由密钥放在 0600 权限的 `~/.config/agent-fleet/apily.env`。

任务执行期间可用 `fleet resource process <PID>` 登记其执行进程的子孙。收单时核对登记的进程启动时间和程序名，只向匹配的 PID 发送终止信号；无法核对或未退出的进程写入残留清单。共享浏览器和模拟器进程不得登记。脱组进程须在仍属于本单执行进程的子孙时登记，无法确认归属的不清理。用 `fleet resource browser <会话名>` 或 `fleet resource simulator <UUID>` 登记的浏览器会话和模拟器会列在残留清单中，不会被自动关闭。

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
- **`maxOutputTokens`**：`models.config.json` 可选正整数，映射为 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`（Apily Neon 与百炼模型用 64000）。SDK 输出超限且已有会话时至多原会话续一次要求分段，不换提供方。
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

- **快速派单**：`fleet-go new fix-card --auth local --goal "修复窄屏卡片溢出" --write /path/to/project --body task.md` 自动拼装精简授权与规则、脱敏、写 brief 并启动；`--dry-run` 只预览，`--no-launch` 只落盘。修订用 `fleet-go amend <名> "<完整最新口径>" --say`，清理用 `fleet-go clean --older-than 7d [--dry-run]`；详规见 [Skill](skill/SKILL.md) 与 [派单纪律](skill/references/dispatch-discipline.md)。
- **OpenAI API 通道**：`fleet openai brief.md` 或 `fleet-go new <名> --to openai ...` 经本机协议适配复用 SDK 工具与上游 Responses API（默认 `sol`，凭据 `OPENAI_CREDIT_API_KEY` 放 `.env` 0600），不占 Codex 额度。
- **状态查询保护**：`fleet status` 与 Node CLI 共用 runs 目录扫描锁，普通查询复用 15 秒缓存（锁竞争最多等 2 秒，忙时返回同条件缓存并标 `statusCachedAt`）；`--fresh` 或无缓存必须完成新扫描。查询超时由 `FLEET_STATUS_TIMEOUT_SECONDS`（默认 60 秒）与 `FLEET_WATCH_TIMEOUT_SECONDS`（默认 95 秒）约束，超时回收专属进程组。
- **文件等待**：`fleet park --until file:<路径> --say "醒来核对报告"` 等待文件出现（相对路径按任务工作目录解析），醒后仍须核对内容与终态。

## GitHub 读请求

通过 fleet 启动的执行器继承 GitHub CLI 代理。普通 GitHub CLI 命令每次直接读取 GitHub。PR 与 Actions 等待共用同一凭据的短期缓存，多项等待可复用登记之后发出的查询。PR 检查进入终态后，会再次核对 PR 头。Actions 取消接力需要新的服务端观察。

`fleet github-reads` 汇总最近一小时由代理处理的上游命令、缓存命中和限流响应，按任务 ID、父进程 PID 和命令类型列前五。额度按 GitHub 返回的数据采样。单条 CLI 命令可能发多个请求，读单位按命令类型估算。GitHub 剩余额度下降时，共享观察缓存的有效期从 60 秒最多延长至 300 秒。GitHub 核心或 GraphQL 剩余额度低于 10% 时，等待先使用有效缓存，其他读请求暂缓，推送和合并使用预留额度。`fleet-go merge-test-pr` 仍会现场核对目标分支和 PR 头。SQLite 发现损坏后自动隔离旧库并重建。目录不可写期间普通命令直接执行 GitHub CLI，等待稍后重试。设置 `FLEET_GITHUB_GUARD=0` 可关闭限频与缓存。

这一统计只覆盖从 fleet 进入的 GitHub CLI 和运行时探针。绝对路径调用、独立进程和 SDK 仍需各自接入。缓存按主机和凭据分隔，只保存等待用的元数据和受支持的 JSON 状态查询。
