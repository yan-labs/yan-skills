## 前端单：只产出 brief
只写派单说明（brief）。先核对用户意图，再走完「需求分析 → 拆解 → 抽象 → 许愿目标」四步。按自明性检查，接单人不看对话也能读懂目标、背景、边界和验收标准。不动手实施，不改项目文件。
按 agent-fleet Skill 的 `references/wish-distillation.md` 必走四步（投入、效果、体验、功能不变，回报 10–100 倍，默认 100 倍；用户给了数字照用）与 `references/dispatch-discipline.md` 正文六段写到 `/tmp/{NAME}/brief.md`。能查到的事实自己查实再写进去：仓库绝对路径、分支、环境、已有基线数字及出处。
写完先跑一次预览核对顶部四步清单、路径、授权块与模型：`fleet-go new <执行单名> --body /tmp/{NAME}/brief.md --brief-from {NAME} --dry-run`（省略 `--to` 自动选 `agy → apily-neon --xhigh`）。报告给出：预览命令原文、按 `~/.agent-fleet/README.md`「派单分工」建议的执行档位及理由（编码/修复/文案/调研主力 Apily Neon，复核/复盘/方向判断用 Codex）、建议的风险档、需派单方拍板的点。
当前环境不能写文件或跑命令时，把 brief 正文完整放进报告的「brief 正文」一节，并写明预览尚未跑，由派单方跑。
