---
name: codex
description: >-
  当用户明确要求直接操作 Codex CLI 作为后台代理（自选 sandbox、codex review、apply、resume 等原生命令，或用 git worktree 并行布置多个 worker）做代码分析、编辑、审查时使用。日常派单按全局 `~/.agent-fleet/README.md`「派单分工」走 agent-fleet（编码、修复、文案、调研默认 Apily Neon，Codex 只派独立复核、复盘、方向判断）；图片生成与网站视觉素材走 imagegen。
---

# Codex 后台代理

用 Codex CLI 承接用户明确要求直接操作原生 CLI 的分析、审查或并行代理任务。图片生成见 [`imagegen/SKILL.md`](../imagegen/SKILL.md)；历史实验记录见 [`references/image-experiments.md`](references/image-experiments.md)。

**路由前提**：按全局 `~/.agent-fleet/README.md`「派单分工」，编码、修复、文案与调研默认交 Apily Neon（`fleet-go new --to gemini --model apily-neon --xhigh`），Codex（`--to gpt`）省着用，只派独立复核、复盘与方向判断，均走 [`agent-fleet`](../agent-fleet/skill/SKILL.md)，不手写 `codex exec`。本 Skill 只在用户明确要求直接用 Codex CLI（自选 sandbox、`codex review`/`apply`/`resume` 等原生子命令、并行 worker 的 worktree 布置）时使用；常规派单不先读本文件。

## Core Principle

**Never block the main conversation on a `codex exec` call.** Always launch via `Bash` with `run_in_background: true` (only a trivial `codex --version` check may run in foreground). Do not sit and poll; wait for the completion notification.

## Launching a Codex Sub-Agent

1. **Pick effort + sandbox from context** — never call `AskUserQuestion` before launching unless the user explicitly asks to be prompted:
   - **Model**: default is `sol` (configured in `~/.codex/config.toml`; check CLI with `codex --version`). Pass `-m` only when the user names another model in the current request.
   - **Reasoning effort**: `medium` by default; `low` for single-file edits with clear boundaries. **Never escalate to `high`/`xhigh` on your own**; use them only on the user's explicit request.
   - **Sandbox**: `read-only` unless the task clearly needs edits (`workspace-write`) or network (`danger-full-access`). Standing authorization exists on this machine for `--full-auto` and `--sandbox danger-full-access` — never ask permission for a sandbox flag, just pick what the task needs and disclose it in the launch line.
   - **No artificial caps**: set no turn, context, or time cap unless the user states one explicitly (`AGENTS.md §3`); still honor global Codex rationing (`~/.agent-fleet/README.md`「派单分工」).
   - **Prompt caching**: cached input is 90% off for 24h — reuse the same prompt prefix across workers when possible.
2. **Write non-trivial prompts to a temp file** and pipe via stdin so quoting never breaks. Always pass `--skip-git-repo-check`, put flags between `exec` and `resume` when resuming, and append `2>/dev/null` by default to suppress stderr thinking noise (drop `2>/dev/null` when debugging failures):
   ```bash
   cat /tmp/codex-prompt-<tag>.md | codex exec --skip-git-repo-check \
     --config model_reasoning_effort="medium" \
     --sandbox read-only \
     -C <workdir> 2>/dev/null
   ```
3. **Launch with `run_in_background: true`**, record shell id + short tag (e.g. `codex-review`), and report in one line naming tag, effort, and sandbox (e.g. `Launched Codex worker codex-review (medium effort, read-only) in background.`).

## Checking Results & Resuming

- When notified of completion, read the captured output (`BashOutput` or `Read`) once — do not re-run. If asked mid-run, read the current buffer once and summarize.
- Summarize findings in a few sentences with `file:line` references. Exit code 0 is not acceptance: check the actual diff and artifacts.
- To continue a completed session without changing model, effort, or sandbox, pass no extra flags after `resume`:
  ```bash
  echo "<new prompt>" | codex exec --skip-git-repo-check resume --last 2>/dev/null
  ```

## Agent Teams (Parallel Codex Workers)

1. Split into **independent** slices; dependent steps stay sequential.
2. Launch each slice in its own background `Bash` call in the same turn with a distinct tag, and track `tag → shell id → one-line goal`.
3. **Avoid edit collisions**: never run two `workspace-write` workers on overlapping files concurrently — serialize them, assign disjoint directories, or give each its own `git worktree` (`git worktree add`).
4. Synthesize findings across workers and surface disagreements explicitly instead of silently picking one.
5. **Team patterns**:
   - **Reviewer team**: parallel `read-only` workers with distinct lenses (security, perf, API).
   - **Builder + reviewer**: sequential (`workspace-write` finishes before `read-only` inspects the diff).
   - **Independent review**: maker and checker must be separate sessions; follow `~/.agent-fleet/README.md`「派单分工」 (prefer Codex `--to gpt --auth review --action 只读`, fallback Claude sub-agent or Apily Neon, read-only diff review, max 1 round).

## Error Handling

- If `codex --version` or a launch fails, run `codex doctor` first, read the error, fix the cause, and **retry at most once**.
- If a background worker exits non-zero, read its tail output, diagnose, and retry at most once. If it still fails (including 402, expired auth, model refusal, empty output, or raw tool-call control tokens), stop and report the exact failure to the user. **Never silently fall back to a Claude sub-agent**, and a Claude sub-agent must not spawn another Claude sub-agent.

## Useful CLI Commands & Flags

| Command | What it does | When it beats `exec` |
|---|---|---|
| `codex review` | Non-interactive repo review (also `codex exec review`) | Purpose-built diff review instead of a hand-written prompt |
| `codex apply` | Applies latest diff to working tree via `git apply` | Lets a `read-only` worker propose changes landed separately |
| `codex doctor` | Diagnoses install, config, auth, runtime health | First move on launch failure, before any retry |
| `codex fork` | Forks a past session | Explore a variant without mutating the original thread |
| `codex resume` / `archive` / `delete` / `unarchive` | Session lifecycle | Long-running threads |
| `codex mcp` / `mcp-server` | Manage or expose MCP servers | Use Codex as a tool for another agent |
| `codex cloud` | Browse Codex Cloud tasks, apply locally | Work started elsewhere |
| `codex update` · `codex features` | Self-update; inspect feature flags | Verify CLI capabilities before assuming gaps |

Preferred `exec` flags:
- **`-o <FILE>` / `--output-last-message <FILE>`**: writes the final message to a file; prefer this over scraping stdout progress logs.
- **`--output-schema <FILE>`**: constrains the final output to a JSON Schema whenever structured data is needed.
