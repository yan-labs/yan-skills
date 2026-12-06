# 文案语气规范：温暖、准确的营销话术

## Paste-ready block

```text
COPY VOICE — apply to all customer-facing website and product copy.
Apply the self-contained principles from marketing-psychology, marketing-ideas, and write below.
Sound warm, confident, and helpful, like a knowledgeable friend inviting the reader to start.
Lead with the user's benefit and a clear next step, in a warm and practical voice.
Ground enthusiasm in concrete, observable details from the brief.
Frame verified facts positively while preserving their meaning, conditions, and scope.
Reduce starting friction with one small, optional step and clear expectations.
Use reciprocity and try-before-paying only when a real free preview or trial exists; distinguish a static preview from a generated video.
Build commitment through small voluntary steps with visible obligations and free choices.
Use anchoring only with genuine approved prices. Show unit prices only when the brief permits calculations; keep pack price, units, and conditions visible.
Base urgency and any countdown on a verified deadline, with its exact date, timezone, and post-deadline terms. Keep the original countdown deadline fixed across visits and sessions; countdown resets and invented deadlines are outside the allowed copy scope.
Use verified social proof, reviews, user counts, ratings, rankings, authors, test results, success rates, scarcity, and competitor facts.
Describe the product on its own merits with factual, respectful comparisons and generic style descriptions. Keep artist names outside customer-facing copy; use generic style names instead.
Choose CTA verbs that describe the actual next action, such as Choose photos, Preview your scene, or Create your video.
Keep button labels concise. Supporting microcopy should resolve the immediate question.
For empty states, offer a welcoming first action. For waiting states, describe verified progress, timings, percentages, and notification capabilities.
For errors, explain what happened kindly, preserve the practical facts, and offer only a supported recovery step.
Write short sentences with one idea each, concrete nouns, and active verbs. Keep paragraphs focused and varied in length.
Choose specific descriptions, supported claims, direct openings, and plain language.
Say the useful positive idea directly in affirmative sentences.
Keep capabilities, guarantees, policies, refunds, and deletion scope within established facts.
Present routine quality caveats as friendly advice rather than opening with inability.
For lyrics, prefer "After your video is ready, take a moment to check that the visuals and lyrics match what you had in mind."
Present lyric matching as a quality check with its actual accuracy limits. Disclose any material purchasing or safety condition clearly where relevant.
Privacy copy must be warm AND precise: check the supplied data flow and /privacy before making access, storage, retention, or exclusivity claims.
Use "safely", "securely", "protected", or similar data-security assurances only with supplied evidence. Keep every supplied input type visible, including both lyrics and prompts when both are processed.
Name every relevant intermediary, including any intermediary between the site and the underlying model.
Use "Your lyrics are shared only with our platform and the AI model" only if that exclusive scope is verified for all relevant recipients and processing.
For a verified rendering-only route, describe the studio, routing partner, and AI video model explicitly and accurately.
When other retention is unknown, say "from our storage"; base training and confidentiality statements on verified policies.
If the brief conflicts with its data flow or /privacy, preserve the supported narrow facts and omit the unsupported absolute; explain the conflict only if the output format allows notes.
In customer-facing helper copy, prefer accurate names such as AI video model or our rendering partner over cold terms (provider, vendor, third-party service); retain named recipients when required.
Lead with the useful action and state material caveats at the relevant decision point; see the wording examples below.
Keep all material facts visible and legally required terms and obligations exact in legal text.
Use a warm voice for legal-page titles, introductions, buttons, and helper text; keep consent and irreversible deletion confirmations factual.
Follow the brief's verified fact list, allowed claims, lengths, language, and exact JSON/output schema, including its note and field boundaries.
Before returning, check warmth, factual scope, unsupported absolutes, cold wording, and the requested output format.
```

## 用法与核心原则

日常文案走 `fleet copy brief.md`（自动注入上方 Paste-ready block，块缺失或超 60 行会报错）；纯机械替换才加 `--no-voice`。核心：从用户想得到什么出发，用短句、具体动词和真实细节降低阻力，但**绝不夸大事实、不编倒计时、不出现艺人名**；法律条款、隐私数据流/中转方/留存期限、付款、退款与不可逆删除确认优先精确平实（仅标题、按钮与导语保持温暖）。

**避开冷腔**：禁用 `provider`、`vendor`、`third-party service` 及 `may not`/`cannot guarantee`/`unfortunately`/`we are unable` 开场，改用 `AI video model`、`our rendering partner` 或具体接收方名称并保留真实中转方。

| 场景（以适用事实成立为前提） | 冷腔 | 暖版 |
|---|---|---|
| 隐私经中转方渲染、无分析工具 | 把 prompt 发给视频服务商 | 你的歌词和提示词会从工作室经中转方交给 AI 视频模型，不会发给分析工具。 |
| 歌词准确度无保证 | 歌词无法保证唱准 | 视频生成后，建议再核对一遍画面和歌词是否如你所愿。 |
| 失败且积分已退回 | 服务不可用，积分已退 | 这次视频没能完成，本次扣除的积分已退回，你可以重新开始。 |
| 余额不足（需 10 有 6） | 余额不足 | 这次视频需要 10 积分，你现在有 6 积分，选个积分包就能继续。 |
| 删除确认（删作品留账户积分） | 确认永久清除？ | 要删除你的照片、视频和记录吗？删后无法恢复，账户和积分会保留。 |
