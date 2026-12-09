#!/bin/zsh
# ensure-ego：保证 Mini 上 ego lite 的浏览器服务在后台跑着，且不抢前台。验收脚本开跑前先调它。
# 用法：ensure-ego.sh            没跑就后台拉起，就绪后把前台还回去；输出一行 JSON（含 ego 版本），退出码 0=就绪
#       ensure-ego.sh --quick    只在进程不在时才拉起（LaunchAgent 每分钟调用这个）
#       ensure-ego.sh --install  安装并加载 LaunchAgent dev.ego-ensure（登录后拉起 + 每 60 秒巡一次）
#       ensure-ego.sh --uninstall
# 原理：ego 冷启动必抢一次前台（open -g -j 也一样，2026-12-03 实测），所以先记下当前前台应用，
#       让 ego-browser 按官方方式拉起服务，再用 NSRunningApplication 隐藏 ego、激活原前台（不走 Apple Events，无 TCC 弹窗）。
#       隐藏状态下按键、粘贴、IME 仍是 isTrusted，页面 visible、rAF 不降频。
# 已知坑：ego-browser 读不到 shell 环境变量、内置 node 调 child_process 会报 ERR_UNKNOWN_ENCODING；ego 会自动更新，报告记本脚本输出的版本。
# 验证：2026-12-03 Mini，ego lite 0.6.4.28（kill -9 后由 LaunchAgent 后台拉起，前台不变）。
set -u
APP="/Applications/ego lite.app"
BID="com.citrolabs.ego.lite"
EGO="$HOME/.local/bin/ego-browser"
LABEL="${EGO_LAUNCHD_LABEL:-dev.ego-ensure}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
SELF="$(realpath "$0" 2>/dev/null || perl -MCwd=abs_path -e 'print abs_path($ARGV[0])' "$0")"

front() { osascript -l JavaScript -e "ObjC.import(\"AppKit\"); \$.NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier.js" 2>/dev/null; }
hide_and_restore() { # $1 = 需要还回前台的 bundle id
  osascript -l JavaScript - "$BID" "$1" <<"JXA" 2>/dev/null
ObjC.import("AppKit");
function run(argv) {
  const ego = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(argv[0]);
  for (let i = 0; i < ego.count; i++) ego.objectAtIndex(i).hide;
  if (argv[1]) { const b = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(argv[1]); if (b.count) b.objectAtIndex(0).activateWithOptions(0); }
  return "";
}
JXA
}
running() { pgrep -f "^$APP/Contents/MacOS/ego lite" >/dev/null; }
ready() { perl -e "alarm shift; exec @ARGV" 60 "$EGO" nodejs -e "console.log((await profiles()).length)" >/dev/null 2>&1; }
version() { defaults read "$APP/Contents/Info" CFBundleShortVersionString 2>/dev/null || echo unknown; }

# EGO_NOTIFICATIONS=ask skips enforcement for permission tests. Existing settings are preserved.
ensure_notifications() {
  [[ ${EGO_NOTIFICATIONS:-} = ask ]] && return 0
  # The running browser owns Preferences. Read the normal profile for the quick path,
  # and use Chromium's settings page for writes so other tasks can stay open.
  python3 - "$HOME/Library/Application Support/Citro Labs/ego lite/Default/Preferences" <<'PYTHON' && return 0
import json, sys
try:
    with open(sys.argv[1]) as prefs:
        value = json.load(prefs)["profile"]["default_content_setting_values"]["notifications"]
except (OSError, ValueError, KeyError, TypeError):
    value = None
sys.exit(0 if value == 2 else 1)
PYTHON
  "$EGO" nodejs <<'JS' >/dev/null
const task = await taskSpace("ego-notifications-" + Date.now());
try {
  const page = task.page("p1");
  await page.goto("chrome://settings/content/notifications");
  const selectBlock = () => {
    function find(root, selector) {
      const match = root.querySelector(selector);
      if (match) return match;
      for (const el of root.querySelectorAll("*")) {
        const nested = el.shadowRoot && find(el.shadowRoot, selector);
        if (nested) return nested;
      }
    }
    const group = find(document, "#notificationDefaultRadioGroup");
    const block = group && find(group.shadowRoot, "#blockRadioOption");
    if (block && !block.checked && !block.disabled) block.click();
    return !!block?.checked;
  };
  for (let i = 0; !await page.evaluate(selectBlock); i++) {
    if (i >= 25) throw Error("Could not select the block notifications setting");
    await page.waitForTimeout(200);
  }
} finally {
  await task.finish({keep: []});
}
JS
}

case "${1:-}" in
  --install)
    mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
    cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/zsh</string><string>$SELF</string><string>--quick</string></array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>60</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/ego-ensure.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/ego-ensure.log</string>
</dict></plist>
PL
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null
    launchctl bootstrap "gui/$(id -u)" "$PLIST" && echo "installed $PLIST -> $SELF"; exit $? ;;
  --uninstall)
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null; rm -f "$PLIST"; echo "removed $LABEL"; exit 0 ;;
esac

[ -d "$APP" ] && [ -x "$EGO" ] || { echo "{\"ok\":false,\"error\":\"ego lite 未安装（$APP / $EGO）\"}"; exit 3; }
if running; then
  if [[ ${1:-} = --quick ]]; then ensure_notifications; exit $?; fi
  ready && { ensure_notifications || exit 1; echo "{\"ok\":true,\"launched\":false,\"ego\":\"$(version)\"}"; exit 0; }
fi
before=$(front)
[ "$before" = "$BID" ] && before=""   # 原本就在用 ego 时不抢回
ready; ok=$?; hid=0
# 冷启动的激活可能晚到，盯 5 秒，ego 跑到前台就再隐藏一次
for i in 1 2 3 4 5 6 7 8 9 10; do
  [ "$(front)" = "$BID" ] && { hide_and_restore "$before"; hid=$((hid+1)); }
  sleep 0.5
done
if [[ $ok = 0 ]]; then ensure_notifications; ok=$?; fi
after=$(front)
echo "{\"ok\":$([ $ok = 0 ] && echo true || echo false),\"launched\":true,\"hidden\":$hid,\"ego\":\"$(version)\",\"frontBefore\":\"$before\",\"frontAfter\":\"$after\",\"at\":\"$(date +%FT%T%z)\"}"
exit $ok
