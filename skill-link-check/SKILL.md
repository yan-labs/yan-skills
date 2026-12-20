---
name: skill-link-check
description: Use when a skill or slash command is missing, duplicated, stale, not loading in Claude or Codex, or inconsistent across `.agents/skills`, `.claude/skills` and `.codex/skills`; includes “skill 没生效”“Codex 读不到 skill”“检查 skill 链接” and broken skill links. Audits project and global layouts (one project or a whole folder of projects); fixes only when asked.
---

# Skill Link Check

## 安装与更新

来源：[Skills.sh](https://skills.sh/example-owner/yan-skills)

```bash
# 首次全局安装，或更新失败时重新安装
npx skills add $SKILLS_SOURCE --skill skill-link-check -g -y

# 更新已安装的全局 Skill
npx skills update skill-link-check -g -y
```

若使用项目级安装，去掉安装命令中的 `-g`；项目级更新使用 `npx skills update skill-link-check -p -y`。

规则：每个 Skill 只有一份源文件，其他位置都是软链。

- 真实源文件只放在 `.agents/skills/<name>/`（全局 `~/.agents/skills`，项目 `<repo>/.agents/skills`）。自己写的全局 Skill 的源码在 yan-skills 仓库，`~/.agents/skills/<name>` 是指向它的软链。
- `.claude/skills` 要么整体链接到 `.agents/skills`（推荐），要么逐个子项链接。
- `.codex/skills` 里除 Codex 自带的 `.system/` 外不放真实目录。Codex 同时读 `~/.codex/skills` 和 `~/.agents/skills`，两边各有一份真实目录时会加载两份，旧的那份照样生效。
- 多个项目都能用的 Skill 放全局；项目 `.agents/skills` 只放这个项目专用的。项目里的全局同名副本会遮住全局版本，而且没人更新，最常见的结果就是“规则改了但代理还在读旧的”。
- 每个 Skill 目录必须有 `SKILL.md`，frontmatter 的 `name` 与目录名一致，否则代理不加载或换个名字加载。

默认只审计、不改文件。用户明确要求修复时，按“修复”一节执行。

## 完成条件与退出码

在 `/goal` 或持续执行任务里，以审计证据完整为完成条件：从目标项目运行脚本，报告每个适用作用域的布局、问题分类和退出状态。有问题时列数量、路径和建议命令；无问题时报告 clean。脚本不修改被审计目录。

- `0`：审计完成且无问题。
- `1`：审计完成且发现问题；这仍是有效结果。
- Python traceback、参数错误或目标不可读：执行失败，查明后重跑。

## 运行方式

```bash
C=~/.agents/skills/skill-link-check/check.py
python3 $C                      # 当前目录项目 + 全局
python3 $C --scan ~/Project     # 扫描目录下所有项目 + 全局
python3 $C --project-root /path/to/project --project-only
python3 $C --global-only
python3 $C --json               # 稳定 JSON 证据；发现问题仍返回 1
```

用户说“全部检查”“还有哪些地方有问题”时用 `--scan` 扫项目根目录；用户有多台机器装了代理时，每台都跑一遍。

想确认 Codex 实际加载了什么，在目标目录跑 `codex debug prompt-input hi`，看 Skills 列表里的名字和 `r0`/`r1` 根目录映射；同名出现两次就是有两份副本。

## 两种合法布局

两种模式都应通过：

1. **Parent symlink**：`.claude/skills` 本身指向 `.agents/skills`。新增 Skill 自动保持一致。
2. **Per-child symlinks**：`.claude/skills` 是真实目录，每个 `.claude/skills/<name>` 指向 `../../.agents/skills/<name>`。

脚本会自动识别模式，不要求为了统一风格而改造一个本来健康的布局。

## 问题分类

- `orphan-in-claude`：`.claude/skills/` 中有真实条目，但 `.agents/skills/` 没有对应源文件。
- `codex-copy`：`.codex/skills/<name>` 是真实目录，`.agents/skills/<name>` 也有一份；Codex 两份都加载。
- `shadows-global`：项目 `.agents/skills/<name>` 是全局同名 Skill 的副本，会遮住全局版本。全局软链本身指向这个项目的不算。
- `codex-only`：Skill 只在 `.codex/skills`，Claude 看不到。
- `missing-link`：源 Skill 存在，但 `.claude/skills` 镜像缺失，Claude 看不到。
- `not-symlink`：逐子项模式下，镜像位置是重复的真实文件或目录。
- `broken-symlink`：链接目标不存在，包括损坏的父级链接和指向另一台机器绝对路径的链接。
- `wrong-target`：链接存在，但指向错误 Skill 或 `.agents/skills` 之外。
- `no-skill-md`：目录里没有 `SKILL.md`，任何代理都不加载（空目录、只剩 references 的残留）。
- `name-mismatch` / `bad-frontmatter`：frontmatter 的 `name` 与目录名不一致或缺失。

## 报告规则

1. 先给总问题数和分类计数；`orphan-in-claude`、`codex-copy`、`shadows-global` 排最前，它们会让代理读到旧内容或读不到。
2. 每项给出名称、证据路径和一行解释，附脚本生成的建议命令。
3. 全部健康时，一句话说明扫了哪些作用域、各是什么布局。

## 修复

只在用户要求修复时执行，逐项先看证据再动手：

1. 重复副本（`codex-copy`、`shadows-global`、`not-symlink`）先 `diff -rq` 对比。没有独有内容就删掉副本、改成软链；有独有内容先报告，不要丢。
2. 不用 `rm -rf` 删真实目录，移到 `~/.Trash/`；Git 仓库里的用 `git rm`，并在该仓库本地提交，不推送。
3. 团队仓库（多人维护、不是用户自己的项目）里的问题只报告，不改。
4. 临时 worktree 里的问题只报告，主分支修好后会跟着消失。
5. 修完重跑脚本，并用 `codex debug prompt-input hi` 抽查 Codex 实际加载结果。

## 验证 Skill 自身

```bash
python3 -m unittest discover -s "$(dirname "$0")/tests" -v
```
