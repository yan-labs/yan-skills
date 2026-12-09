#!/bin/zsh
# probe.sh：ego 能力自检（ego 自动更新后、或怀疑可信输入失效时跑一次）。后台运行，不抢前台。
# 用法：probe.sh [输出目录]   默认 /tmp/ego-probe-<时间>；输出一行 JSON，全部通过退出 0。
# 检查项：按键/粘贴/IME 组合事件 isTrusted、粘贴内容正确、页面 visible、rAF 不降频、
#        CPU 降速生效（Emulation.setCPUThrottlingRate）、读到页面 console、前台应用不变。
# 验证：2026-12-03 Mini，ego lite 0.6.4.28 全部通过。
set -u
DIR="$(dirname "$(realpath "$0" 2>/dev/null || perl -MCwd=abs_path -e 'print abs_path($ARGV[0])' "$0")")"; OUT="${1:-/tmp/ego-probe-$(date +%Y%m%d-%H%M%S)}"; mkdir -p "$OUT"
"$DIR/ensure-ego.sh" >/dev/null || { echo "{\"ok\":false,\"error\":\"ensure-ego failed\"}"; exit 3; }
cp "$DIR/probe-page.html" "$OUT/index.html"
PORT=$(python3 -c "import socket;s=socket.socket();s.bind((\"127.0.0.1\",0));print(s.getsockname()[1])")
python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$OUT" >/dev/null 2>&1 & SRV=$!
trap "kill $SRV 2>/dev/null" EXIT
front() { osascript -l JavaScript -e "ObjC.import(\"AppKit\"); \$.NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier.js" 2>/dev/null; }
before=$(front)
cat > "$OUT/probe.js" <<JS
const task = await taskSpace("ego-probe-$$");
const page = task.page("p1");
const out = { space: task.spaceId };
try {
  await page.goto("http://127.0.0.1:$PORT/index.html");
  await page.waitForSelector("#inp");
  out.notificationPermission = await page.evaluate(() => Notification.permission);
  await page.click("#inp", { label: "focus probe input" });
  await page.keyboard.type("abc");
  await page.keyboard.paste("粘贴-$$");
  await page.click("#ed", { label: "focus probe editor" });
  await page.cdp("Input.imeSetComposition", { text: "zhong", selectionStart: 5, selectionEnd: 5 });
  await page.cdp("Input.insertText", { text: "中" });
  const r1 = await page.evaluate(() => window.__raf);
  await page.waitForTimeout(1000);
  const st = await page.evaluate(() => ({ raf: window.__raf, vis: document.visibilityState, inp: document.querySelector("#inp").value,
    ed: document.querySelector("#ed").textContent, ev: window.__ev.filter(e => ["keydown","paste","compositionstart","compositionupdate"].includes(e.t)) }));
  out.rafPer1s = st.raf - r1; out.visible = st.vis === "visible";
  out.keysTrusted = st.ev.filter(e => e.t === "keydown").every(e => e.trusted) && st.ev.some(e => e.t === "keydown");
  out.pasteTrusted = st.ev.some(e => e.t === "paste" && e.trusted && e.clip === "粘贴-$$");
  out.imeTrusted = st.ev.some(e => e.t === "compositionstart" && e.trusted) && st.ed.includes("中");
  out.inputValue = st.inp;
  const bench = () => page.evaluate(() => { const t = performance.now(); let x = 0; for (let i = 0; i < 2e7; i++) x += i % 7; return performance.now() - t; });
  const c1 = await bench(); await page.cdp("Emulation.setCPUThrottlingRate", { rate: 4 }); const c4 = await bench(); await page.cdp("Emulation.setCPUThrottlingRate", { rate: 1 });
  out.cpuThrottle = { x1: Math.round(c1), x4: Math.round(c4), ok: c4 > c1 * 2 };
  await page.cdp("egoAutomated.disable"); await page.cdp("Runtime.enable"); await page.events();
  await page.evaluate(() => console.log("ego-probe-console"));
  await page.waitForTimeout(300);
  out.consoleOk = (await page.events()).some(e => JSON.stringify(e).includes("ego-probe-console"));
  out.shot = await page.screenshot({ path: "$OUT/probe.png" });
} catch (e) { out.error = String(e).slice(0, 300); }
console.log(JSON.stringify(out));
JS
RES=$("$HOME/.local/bin/ego-browser" nodejs < "$OUT/probe.js" 2>&1 | grep "^{" | tail -1)
"$HOME/.local/bin/ego-browser" nodejs -e "const t=(await listTaskSpaces()).find(s=>s.name===\"ego-probe-$$\"); if(t) await (await taskSpace(t.id)).finish({keep:[]})" >/dev/null 2>&1
after=$(front)
VER=$(defaults read "/Applications/ego lite.app/Contents/Info" CFBundleShortVersionString 2>/dev/null)
python3 - "$RES" "$before" "$after" "$VER" "$OUT" <<"PY"
import json,os,sys
raw,before,after,ver,out=sys.argv[1:]
try: r=json.loads(raw)
except ValueError: r={"error":raw[:300]}
r.update(ego=ver,frontBefore=before,frontAfter=after,frontUnchanged=before==after,out=out)
keys=["visible","keysTrusted","pasteTrusted","imeTrusted","consoleOk","frontUnchanged"]
if os.environ.get("EGO_NOTIFICATIONS") != "ask":
    r["notificationsDenied"] = r.get("notificationPermission") == "denied"
    keys.append("notificationsDenied")
r["ok"]=all(r.get(k) for k in keys) and r.get("cpuThrottle",{}).get("ok",False) and r.get("rafPer1s",0)>30 and "error" not in r
print(json.dumps(r,ensure_ascii=False)); sys.exit(0 if r["ok"] else 1)
PY
