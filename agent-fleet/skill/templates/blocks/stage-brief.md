## 前端单：只产出 brief
本单是三段式的前端：把意图读准、提炼许愿目标、写出一份可以直接派给执行者的 brief 正文。不动手实施，不改项目文件。
按 agent-fleet Skill 的 `references/wish-distillation.md` 提炼（先想清为谁做、极致是什么样、怎么量、基线从哪来），按 `references/dispatch-discipline.md` 的五段写正文，写到 `/tmp/{NAME}/brief.md`。能查到的事实自己查实再写进去：仓库绝对路径、分支、环境、已有基线数字及出处。
写完先跑一次预览确认拼装结果：`fleet-go new <执行单名> --to <执行者> --body /tmp/{NAME}/brief.md --brief-from {NAME} --dry-run`（派单工具不设拦截，预览只用于核对路径、授权块与模型）。报告里给出：这条预览命令原文、建议的执行档位及理由（编码用 GPT 默认 Terra `xhigh` / 复杂重要用 Sol `high`，或 Neon；文案/Skill/规则用 `agy` 没额度走 Neon）、建议的风险档、你拿不准需要派单方定的点。
当前环境不能写文件或跑命令时，把 brief 正文完整放进报告的「brief 正文」一节，并写明预览尚未跑，由派单方跑。
