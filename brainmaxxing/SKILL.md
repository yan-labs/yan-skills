---
name: brainmaxxing
description: 学习循环：复盘本次对话，把经验写进对的记忆层（reflect）；挖历史对话和派单报告里反复出现的纠正（ruminate）；跨层体检规则的重复与矛盾（meditate）；维护通用工程原则库。触发：reflect、复盘、记下来、ruminate、挖历史对话、meditate、整理规则、查规则冲突、工程原则。
metadata:
  version: "1.0.0"
  upstream: "github.com/poteto/brainmaxxing（MIT，见 LICENSE.upstream）"
---

# brainmaxxing

改编自 poteto/brainmaxxing。原版自带一个记忆库，这里**不另存规则**：只负责什么时候学、从哪学、写到哪，规则写进已有的记忆层，同一条规则只存一处。

## 和 rankup、agent-fleet 的分工

| Skill | 管什么 |
|---|---|
| rankup | 项目记忆和用户全局记忆（`<项目>/.rankup/`、`~/.rankup/`），以及记忆条目格式、蒸馏四步、Agent 记忆精简（rankup `references/maintenance.md`「七」、`references/agent-memory.md`） |
| agent-fleet | 派单、规划、复核、巡检；派单偏好在调遣令和 `~/.agent-fleet/README.md` |
| brainmaxxing | 三个学习动作（reflect、ruminate、meditate）和通用工程原则库 `~/.agents/brain/` |

原版的 plan、review 两个技能已并入 agent-fleet 的方案单和复核单：写方案或做复核时，要展开推理就读原则库对应条目。

## 优先级

层级优先级照全局 `AGENTS.md` §2.2。原则库算「Skill 默认」，排在最后：和任何上层冲突时以上层为准，并在 meditate 时改掉原则库里的冲突。

## 路由表：经验写到哪（唯一真源）

先过两道：能用代码、脚本、hook、测试防住的，去修实现，不写规则；只发生一次的，不写或只写进记录。剩下的按下表：

| 经验类型 | 去处 |
|---|---|
| 某项目的事实、规则、状态、坑 | `<项目>/.rankup/`，按 rankup「沉淀义务」分文件；没有 `.rankup/` 的项目写项目 `AGENTS.md` 或 `HANDOFF.md` |
| 某项目的凭据位置（不是凭据值）、资源 ID | `<项目>/.rankup/secrets.md`、`infrastructure.md` |
| 某项目的派单手册、场景、部署目标、上下文映射 | `<项目>/.agent-fleet/`（`handbook.md`、`scenes/`、`context-map.json`） |
| 跨项目的用户偏好 | `~/.rankup/preferences.md` |
| 跨项目、已验证的环境与工具经验 | `~/.rankup/lessons.md` |
| 跨项目的账号档位、提供方能力、本机凭据路径 | `~/.rankup/provider-accounts.md` |
| 对别的用户也成立的 rankup 方法 | `~/.rankup/upstream-candidates.md`，过晋升门再进 Skill 源码 |
| 执行者、模型、派单偏好 | 短期用 `fleet-go order set`；长期写 `~/.agent-fleet/README.md`「派单分工」 |
| 全局上下文映射、巡检做法 | `~/.agent-fleet/context-map.json`、`patrol-brief.md` |
| 常设授权、产品决策 | 配置仓 `decisions.md`（只写长期规则，原地改，不存原话，历史看 git） |
| 所有 Agent 都该守的行为规则 | 全局 `AGENTS.md` |
| 某个 Skill 的做法、步骤、坑 | 该 Skill 的 `SKILL.md` 或 `references/` |
| 跨领域都成立的工程原则 | `~/.agents/brain/principles/`，同时更新 `principles.md` |
| 只对本机 Claude 主会话有用、又不该进仓库的个人事实 | Claude 自动记忆 `~/.claude/projects/<项目>/memory/`；和上面任何一层重复就删掉这里的 |

用户纠正的原话不进任何规则层：留在项目 journal、任务报告或提交说明里。

写法统一照 rankup：条目格式、蒸馏四步、晋升与下沉、体积上限见 `maintenance.md`「七」，自动记忆见 `agent-memory.md`。先搜同主题，已有就原地改，没有才新增。

## 在哪台机器、怎么改

`~/.rankup/`、`~/.agent-fleet/`、`~/.agents/AGENTS.md`、`~/.agents/brain/` 是配置仓里文件的软链，Skill 多数是 Skill 仓的软链。改这些文件按全局 `AGENTS.md` 的机器与分支规则：在规定的机器上开 worktree 改、提交、推送，其他机器拉取后重跑 link 脚本。自动记忆不进仓库，在它所在的机器上直接改。

## 三个动作

| 动作 | 什么时候做 | 步骤 |
|---|---|---|
| reflect | 用户纠正之后、任务收尾、主会话交班前 | [references/reflect.md](references/reflect.md) |
| ruminate | 每月一次；新项目起步或换机器时 | [references/ruminate.md](references/ruminate.md) |
| meditate | ruminate 之后；记忆 lint 报重复或超限时 | [references/meditate.md](references/meditate.md) |

## 共同约束

- 不把决定推给用户：能查的自己查，有默认值就用默认值，直接写，报告里列清单。只有要删或推翻授权、偏好类条目又拿不准时，保留原条目并标「未确认」。
- 读和分析可以并行交给只读执行者；汇总判断和定稿在主会话做，实际写入按上一节「在哪台机器、怎么改」执行。
- 密钥不进规则、报告和提交；导出历史对话时脚本先脱敏。
- 报告写清：写了哪几条、各写进哪个文件；没写的给一句理由。
