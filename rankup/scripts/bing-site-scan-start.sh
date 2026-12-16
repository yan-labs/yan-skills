#!/bin/zsh
# 在 Bing Webmaster 为一个站发起 Site Scan（免费技术体检）。
# 用法：bing-site-scan-start.sh <host> [pages=100]   前提：OpenCLI 真实 Chrome 已登录 Bing Webmaster，host 已验证。
# 流程：打开 Site Scan → 点 Start new scan → 读弹窗里的 Quota left（全账号合计，不够就取消并退出 3）→
#       填名称 baseline-<host>-<日期> 与页数 → Start Scan → 回读列表里出现该任务（Queued/Running）才算成功，否则退出 4。
# 限流教训：和 bing-site-explorer.sh 共用账号限流，别并发；连续建任务之间至少隔 12 秒，建完一批后隔几分钟再回读。
export PATH=$HOME/Library/pnpm/bin:$HOME/.local/bin:$PATH
H=$1; N=${2:-100}; S=bing-scan-${H//./-}; D=$(date +%m%d)
oc() { opencli browser --session $S "$@"; }
oc --window dedicated open "https://www.bing.com/webmasters/sitescan?siteUrl=https%3A%2F%2F${H}%2F" >/dev/null 2>&1
sleep 10
oc eval '(()=>{const b=[...document.querySelectorAll("button")].find(e=>/Start new scan/.test(e.textContent));if(!b)return "nobtn";b.click();return "clicked"})()' >/dev/null 2>&1
sleep 3
Q=$(oc eval '(document.body.innerText.match(/Quota left\s*:\s*(\d+)/)||[0,"-1"])[1]' 2>&1 | python3 -c "import sys,json;print(json.load(sys.stdin).get('data'))" 2>/dev/null)
echo "quota left: $Q" >&2
if [ -z "$Q" ] || [ "$Q" -lt "$N" ]; then
  echo "quota $Q < $N pages: not starting $H" >&2
  oc eval '(()=>{const b=[...document.querySelectorAll("button")].find(e=>/^\s*Cancel\s*$/.test(e.textContent));if(b)b.click()})()' >/dev/null 2>&1
  oc close >/dev/null 2>&1; exit 3
fi
oc eval '(()=>{
const set=(el,v)=>{const d=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value");d.set.call(el,v);el.dispatchEvent(new Event("input",{bubbles:true}));el.dispatchEvent(new Event("change",{bubbles:true}));};
const ins=[...document.querySelectorAll("input")].filter(i=>i.type==="text"||i.type==="number"||i.type==="");
const name=ins.find(i=>/name of the scan/i.test(i.placeholder||""));
const lim=ins.find(i=>!i.placeholder&&!/^https?:/.test(i.value)&&i!==name);
if(!name||!lim)return "noinputs";
set(name,"baseline-'"$H"'-'"$D"'");set(lim,"'"$N"'");return "filled"})()' >/dev/null 2>&1
sleep 1
oc eval '(()=>{const b=[...document.querySelectorAll("button")].find(e=>/^\s*Start Scan\s*$/.test(e.textContent));if(!b||b.disabled)return "nostart";b.click();return "started"})()' >/dev/null 2>&1
sleep 10
R=$(oc eval '/Queued|Running|In progress|Completed/.test(document.body.innerText)?"ok":"missing"' 2>&1 | python3 -c "import sys,json;print(json.load(sys.stdin).get('data'))" 2>/dev/null)
oc close >/dev/null 2>&1
echo "$H scan: $R" >&2
[ "$R" = "ok" ] || exit 4
