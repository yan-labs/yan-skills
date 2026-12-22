#!/bin/zsh
# Bing Webmaster「Site Explorer」全量 URL 清单（含状态码、收录状态、最近抓取日）。
# 用法：bing-site-explorer.sh <host> [out.json]   例：bing-site-explorer.sh example.com /tmp/bing-example.json
# 前提：OpenCLI 真实 Chrome 已登录 Bing Webmaster（bing-ensure-login.mjs check 通过），host 已在该账号下验证。
# 输出：{"0":[{p:URL, h:上次抓取 HTTP 码, s:Indexed|Warning|Excluded|Error, c:最近抓取日, d:发现日, i:展示数, k:点击数}]}
# 做法：打开 Site Explorer，用页面自己的一次过滤切换截获 X-CSRF-Token，再在页内逐目录异步调用
#       /webmasters/api/siteexplorer/{folders,urls}（FilterBy=0 即 All URLs），本机轮询 window.__done。
# 限流教训（2026-12-16 实测）：Bing 网页接口对整个账号限流，返回「too many requests」页面，
#   一旦触发 30 分钟以上不恢复，期间任何探测都可能续期；多会话并发会互相牵连，别的任务也读不了。
#   所以：每次只跑一个站、请求间隔 ≥1 秒（脚本已内置）、只用 FilterBy=0 一种过滤、用完即关会话；
#   token len 为 0 说明正被限流，停手等 30 分钟，不要反复重试。
export PATH=$HOME/Library/pnpm/bin:$HOME/.local/bin:$PATH
HERE=${0:A:h}
H=$1; OUT=${2:-/tmp/bing-se-$H.json}
S=bing-se-${H//./-}
SITE="https://$H/"
oc() { opencli browser --session $S "$@"; }
oc --window dedicated open "https://www.bing.com/webmasters/siteexplorer?siteUrl=https%3A%2F%2F${H}%2F" >/dev/null 2>&1
sleep 10
oc eval "(()=>{const of=window.fetch;window.fetch=function(u,o){try{const h=o&&o.headers;if(h){const t=h['X-CSRF-Token']||(h.get&&h.get('X-CSRF-Token'));if(t)window.__tok=t}}catch(e){};return of.apply(this,arguments)};window.__site='$SITE';window.__call=async(p,b)=>{await new Promise(r=>setTimeout(r,1000));const r=await fetch('/webmasters/api/'+p,{method:'POST',headers:{Accept:'application/json','Content-Type':'application/json','X-CSRF-Token':window.__tok},body:JSON.stringify(b)});const t=await r.text();try{return JSON.parse(t)}catch(e){return {status:r.status,t:t.slice(0,300)}}};return 1})()" >/dev/null 2>&1
oc eval "(()=>{const b=[...document.querySelectorAll('button,[role=combobox],[aria-haspopup]')].find(e=>/Indexed URLs|All URLs/.test(e.textContent)&&!/ms-Dropdown-item/.test(e.className));if(!b)return 'nobtn';b.click();return 'o'})()" >/dev/null 2>&1
sleep 1.5
oc eval "(()=>{const o=[...document.querySelectorAll('button.ms-Dropdown-item')].find(b=>/redirecting/.test(b.textContent));if(!o)return 'noopt';o.click();return 's'})()" >/dev/null 2>&1
sleep 3
TL=$(oc eval "String(window.__tok||'').length" 2>&1 | python3 -c "import sys,json;print(json.load(sys.stdin)['data'])")
echo "token len $TL" >&2
if [ "$TL" = "0" ]; then echo "no token: Bing is rate limiting or the page did not load; wait 30 min" >&2; oc close >/dev/null 2>&1; exit 2; fi
oc eval "$(cat $HERE/bing-site-explorer.js)" >/dev/null 2>&1
for i in $(seq 1 90); do
  sleep 8
  D=$(oc eval "String(window.__done)+':'+window.__prog" 2>&1 | python3 -c "import sys,json;print(json.load(sys.stdin)['data'])" 2>/dev/null)
  case "$D" in true:*) break;; esac
done
echo "done=$D" >&2
oc eval "window.__res" 2>&1 | OUT=$OUT python3 -c "
import sys,json,os
d=json.load(sys.stdin)
if not d.get('ok'): print(d, file=sys.stderr); sys.exit(1)
open(os.environ['OUT'],'w').write(d['data'])
r=json.loads(d['data'])
print({k:(len(v) if isinstance(v,list) else v) for k,v in r.items()})
"
oc close >/dev/null 2>&1
