# meditate：跨层体检

让每条规则只写一处、层与层不矛盾、原则库保持精炼。

和 rankup doctor 的分工：doctor 管单个项目 `.rankup/` 的格式与清理；meditate 管各层之间的重复和矛盾，这些层是全局 `AGENTS.md`、配置仓 `decisions.md`、`~/.rankup/`、`~/.agent-fleet/`、原则库、自动记忆和 Skill；查某个项目时再加它的 `.rankup/` 与 `.agent-fleet/`。

## 1. 快照（只读）

```bash
S=<本Skill>/scripts/snapshot.sh; O=/tmp/meditate-<日期>; mkdir -p $O
CFG=$(dirname "$(readlink ~/.agents/AGENTS.md)")   # 配置仓目录
sh $S $O/rules.md ~/.agents/AGENTS.md "$CFG/decisions.md" ~/.agents/brain \
  $(find -L ~/.rankup -maxdepth 1 -name '*.md') \
  ~/.agent-fleet/README.md ~/.agent-fleet/dispatch-order.md ~/.agent-fleet/patrol-brief.md
sh $S $O/memory.md $(find ~/.claude/projects -maxdepth 2 -type d -name memory 2>/dev/null)
sh $S $O/skills.md <要查的 Skill 目录…>
```

`~/.rankup` 只取顶层规则文件，不收 `research/`、`evidence/` 里的证据；目录参数里的 `evidence/` 也会被跳过。

rankup 记忆 lint 已有的告警一并带上。

## 2. 审计（只读，可以交给一个只读执行者）

逐条标出：

- **重复**：同一规则出现在两层以上。归属层留全文，其余改成指针。
- **矛盾**：两层说法相反。按 SKILL.md 的优先级以上层为准，改下层。
- **过期**：引用的文件、命令、执行者已不存在（用 `ls`、`grep` 核实，不凭印象）。
- **放错层**：按路由表应该搬家的。
- **原则库**：和 `AGENTS.md` 或 agent-fleet「六条工程共识」重复的，原则库保留长版解释，开头指向短版；冲突的改原则库。新原则必须同时满足三条：推不出来（不是已有原则换个领域）、至少两处证据、能改变以后的做法。
- **Skill**：能改成脚本、lint、hook 的文字规则。
- **自动记忆**：按 rankup `agent-memory.md` 逐条判留、搬、删。

## 3. 落笔

直接改，不等用户逐条批。在仓库里的文件按 SKILL.md「在哪台机器、怎么改」处理。授权、偏好类条目拿不准就保留，并标「未确认」。改完通读改过的文件，再用 rankup 收尾第 ① 步的 `ref-scan` 查旧说法有没有残留（它默认只扫 rankup 自己，跨仓要用 `--rankup <目录>` 把配置仓和改过的 Skill 目录逐个加上）。

## 4. 报告

```
## meditate 结果
- 去重：N 条（原文件 → 指针）
- 矛盾：N 条（以哪一层为准）
- 过期 / 搬家：N 条
- 原则库：新增 / 合并 / 删除各几条
- 未确认：<条目与原因>
```
