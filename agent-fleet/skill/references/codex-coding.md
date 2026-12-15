# Codex 与 Review
`--to gpt` 默认 Astra(high)，`--sol` 切 Sol，`--low|--high|--xhigh` 控思考，关 fast；优先 `app-server`，失败退 `exec`。

## 可直接使用的 review 提示词
```text
你是独立 reviewer，只读审查不改项目（只在自己的 mktemp -d 建删）。只报高置信可达问题（正确/数据/权限/用户流），写位置+触发+影响+最小修复，不含猜测与风格。最多3条（超注余数）；无问题回“通过：未发现需要修复的实际问题。”。
```
