# 执行与运维细则
- 共识：追根因、质疑定义（「问题定义疑点：…」）、先查代码文档、写二三阶影响、参考成熟实现、结论前自证；守 `AGENTS.md`；禁模式 `pkill`/`killall`（`pgrep -fl` + `kill <PID>`）。
- 等待：>2m 用 `fleet park --until <job:ID|gh-run:URL@SHA|gh-pr:URL@SHA[#chk]|deploy:{...}|reply|review> --say "<动作>"`（长命令 `fleet bg`，推分支 `fleet push-head`）；硬伤/缺口 `fleet signal --kind challenge|decision|resource`；换班五段（现状/决策/坑/剩余/下一步）写 `.checkpoint.md`。
- 报告：`## 结论` 首行完成/部分完成/受阻/需裁定（复核：可放行/不可放行，必修写影响+频率，罕见入「记录不修」）；清 `/tmp/<名>/`、进程与已合 worktree。
- 工具：`fleet archive-runs --restore` · `bin/fleet-{line,handoff}-check.mjs` · `fleet web start|say|close|list`。
