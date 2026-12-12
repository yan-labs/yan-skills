## 前端单：只产出 brief
只写派单说明（brief）。先核对用户意图，再把期望结果写成可实测的目标。按自明性检查，接单人不看对话也能读懂目标、背景、边界和验收标准。不动手实施，不改项目文件。
按 agent-fleet Skill 的 `references/wish-distillation.md` 提炼（先想清为谁做、极致是什么样、怎么量、基线从哪来），按 `references/dispatch-discipline.md` 的五段写正文，写到 `/tmp/{NAME}/brief.md`。能查到的事实自己查实再写进去：仓库绝对路径、分支、环境、已有基线数字及出处。
写完先跑一次预览确认拼装结果：`fleet-go new <执行单名> --body /tmp/{NAME}/brief.md --brief-from {NAME} --dry-run`（派单工具不设拦截，省略 `--to` 默认按 `agy` 优先、没额度落到 `apily-neon --xhigh` 自动选；预览只用于核对路径、授权块与模型）。报告里给出：这条预览命令原文、建议的执行档位及理由（默认 `agy`，没额度走 `apily-neon --xhigh`）、建议的风险档、你拿不准需要派单方定的点。
当前环境不能写文件或跑命令时，把 brief 正文完整放进报告的「brief 正文」一节，并写明预览尚未跑，由派单方跑。
