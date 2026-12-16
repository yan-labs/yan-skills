---
name: codex
description: >-
  用户明确要求直接用 Codex CLI 做代码分析、编辑、审查或工作树编排时使用。
---

# Codex 后台代理

图片生成见 [imagegen](../imagegen/SKILL.md)，历史实验见[记录](references/image-experiments.md)。

日常用 [agent-fleet](../agent-fleet/skill/SKILL.md) 派单，按 `~/.agent-fleet/README.md`「派单分工」选执行者。

## Core Principle

**Never block the main conversation on a `codex exec` call.** Always launch via `Bash` with `run_in_background: true` (only a trivial `codex --version` check may run in foreground). Do not sit and poll; wait for the completion notification.

## Launching a Codex Sub-Agent

1. **Pick the sandbox from the task**. Use `read-only` for inspection, `workspace-write` for edits, and broader access only when the task requires it and the existing authorization covers it. Use the installed config defaults for native CLI. Model and effort guidance lives in [Codex dispatch](../agent-fleet/skill/references/codex-coding.md) and `~/.agent-fleet/dispatch-order.md`.
2. **Write non-trivial prompts to a temp file** and pipe via stdin so quoting never breaks. Always pass `--skip-git-repo-check`, put flags between `exec` and `resume` when resuming, and append `2>/dev/null` by default to suppress stderr thinking noise (drop `2>/dev/null` when debugging failures):
   ```bash
   cat /tmp/codex-prompt-<tag>.md | codex exec --skip-git-repo-check \
     --sandbox read-only \
     -C <workdir> 2>/dev/null
   ```
3. **Launch with `run_in_background: true`**, record shell id + short tag (e.g. `codex-review`), and report in one line naming tag, effort, and sandbox (e.g. `Launched Codex worker codex-review (read-only) in background.`).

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
   - **Independent review** uses a separate, read-only session to inspect the diff.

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
