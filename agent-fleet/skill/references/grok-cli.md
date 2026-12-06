# Grok Build CLI

派单主推 `fleet-go new <名> --to grok`（底层 `fleet grok-cli` / `fleet grok`，调用 `@xai-official/grok`）。

- **启动与模型**：先 `grok models` 核对登录和可用模型（`--model` 覆写）。原样透传代理变量（Rust CLI 不认 `NODE_USE_ENV_PROXY`，终端须配 `HTTPS_PROXY`/`ALL_PROXY`），自动设 `GROK_DISABLE_AUTOUPDATER=1`。支持 `--review`、`--max-turns`、`--reasoning-effort`、`--expect-changes`、`--no-wait`/`--attach`；在途 `fleet say` / `amend --say` 与 `resume` 通过 `-r <sessionId>` 续同一会话（未出 `sessionId` 时报错不杀进程）。
- **内置图片与视频**：`image_gen`、`image_edit`、`image_to_video`、`reference_to_video` 走当前 OAuth 账号且无 model 参数，只传工具支持的输入；派单用 `--to grok --make image|video` 并在 brief 写清输入、规格与落盘路径（须有费用授权，ZDR/privacy 错误如实报告）。
- **输出与权限**：解析 `streaming-json` 写 `.result.md` 与 `.grok.json`，仅 `end_turn` 正常通过（`cancelled`/`max_turns`/空结果/裸工具控制 token 均 fail）。写任务与 review 都传 `--always-approve`（本机沙箱不生效，只读靠 brief 约定；文件变更核验自动排除 `.git`/`node_modules`/`.grok`）；默认不放开 `--subagents`。
- **登录、额度与常见坑**：OAuth 用 `grok login --oauth`（`XAI_API_KEY` 仅在授权按量计费时用，不读 `auth.json`）。额度在交互 TUI 输入 `/usage` 查；402 耗尽按调遣令等重置、编码按[换手顺位](fallback-chains.md)换手。安装升级指定明确版本（如 `@xai-official/grok@1.0.49` 及以上），以 `grok --version`/`grok models` 实测为准（忽略无害的 postinstall 拦截警告）。
