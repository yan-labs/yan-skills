#!/bin/sh
# 把若干文件和目录里的 .md 合成一份快照，供 meditate 一次读完。
# 用法：snapshot.sh <输出文件> <文件或目录>...
# 软链会被跟随（~/.rankup 等全局记忆多是软链）；每个文件前加 "=== 路径 ===" 分隔。
# 改编自 github.com/poteto/brainmaxxing（MIT）。

case "${1:-}" in -h|--help) sed -n '2,5p' "$0"; exit 0;; esac
output="${1:?用法：snapshot.sh <输出文件> <文件或目录>...}"; shift
# 没给路径（例如 find 没找到任何目录）时生成空快照，不报错。
[ $# -gt 0 ] || echo "没有路径，生成空快照：$output" >&2

: > "$output"
for src in "$@"; do
  if [ -d "$src" ]; then
    find -L "$src" -name '*.md' -type f -not -path '*/node_modules/*' -not -path '*/.git/*' \
      -not -path '*/evidence/*' | sort
  elif [ -f "$src" ]; then
    echo "$src"
  else
    echo "跳过不存在的路径：$src" >&2
  fi
done | while IFS= read -r f; do
  printf '=== %s ===\n' "$f" >> "$output"
  cat "$f" >> "$output"
  printf '\n\n' >> "$output"
done

echo "$output"
