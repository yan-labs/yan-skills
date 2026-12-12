# 在 Mac Mini 上用 Colab 跑 GPU 任务

显卡能加速的渲染、训练或批量计算优先用 Colab。只上传获准离开本机的输入。普通编译和测试仍按原分工执行。

**只用会员赠额，不买额外计算单元，不改订阅。每单必须设总时长硬超时。无论成功、失败还是超时，都必须立即释放并回读。**

## 先查额度，再选卡

在本单私有目录把下例存为 `run.sh`。先用 `bash run.sh` 只查余额、每小时总消耗和服务端会话。确认赠额够用、输入可上传，再用 `bash run.sh run`。任务状态含临时连接凭据，必须放在本单专用的 16 MiB 内存卷。建卷失败就停，禁止回退到普通目录。不要导出凭据、重新授权或挂载云盘。

账号可选项看 Colab 的「更改运行时类型」。小任务先选 T4 或 L4。显存或吞吐不足再按授权选 A100、G4 或 H100，库存以实际申请为准。必须写准确型号，不能假定拼错会报错。申请前后各查一次 `colab --config "$state" usage`，多单并行时总速率不能当作单卡费率。A100 高内存规格可在申请时加 `--high-mem`。

## 一次任务从申请到释放

准备 `input.zip` 和 `job.py`，让 Python 脚本读取 `/content/input.zip`，把结果写到 `/content/result.zip`。先核对余额和会话，再按任务调整 600 秒总上限。命令自带的 `--timeout` 只管连续无输出的时间。

```bash
set -euo pipefail
umask 077
export PATH="$PATH:/usr/sbin:/sbin"
export job="gpu-$(uuidgen)" card=T4
root=$(mktemp -d "$PWD/.colab.XXXXXXXX")
export state="$root/ram/sessions.json"
disk=$(diskutil image attach --noMount ram://32768 | awk 'NR==1{print $1}')
[[ $disk =~ ^/dev/disk[0-9]+$ ]] || exit 1
started=0
cleanup() {
  local rc=$? failed=0
  if (( started )); then
    timeout 30 colab --config "$state" stop -s "$job" || failed=1
    timeout 20 colab --config "$state" sessions || failed=1
    timeout 20 colab --config "$state" usage || failed=1
    if (( failed )) && [[ -s $state ]]; then
      echo "立即复查并释放，保留内存卷 $disk $state $job"
      exit 1
    fi
  fi
  diskutil eject "$disk"
  rmdir "$root/ram" 2>/dev/null || :
  rmdir "$root"
  if (( failed && rc == 0 )); then exit 1; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
[[ $(diskutil info -plist "$disk" | plutil -extract TotalSize raw -) == 16777216 ]]
/sbin/newfs_hfs -v ColabState "$disk"
mkdir -m 500 "$root/ram"
diskutil mount nobrowse -mountPoint "$root/ram" "$disk"
[[ $(df "$root/ram" | awk 'END{print $1}') == "$disk" ]]
chmod 700 "$root/ram"
if [[ ${1:-} != run ]]; then
  timeout 20 colab --config "$state" usage
  timeout 20 colab --config "$state" sessions
  exit 0
fi
echo "$job $state $disk"
started=1
timeout -k 10 600 bash -ec '
  colab --config "$state" new -s "$job" --gpu "$card"
  colab --config "$state" usage
  colab --config "$state" upload -s "$job" input.zip /content/input.zip
  colab --config "$state" exec -s "$job" --timeout 120 -f job.py
  colab --config "$state" download -s "$job" /content/result.zip result.zip
'
```

先核对服务端列表里已无本单，再校验下载文件。若释放未确认，在原桌面环境用输出的路径和名称立即重试 `colab --config "$state" stop -s "$job"`。同样带上 `--config "$state"` 查 sessions 和 usage。确认已释放后用 `diskutil eject "$disk"` 卸载保留的本单卷，清掉空目录。禁止 `--all`。只有本单在跑时，结束后实例数和每小时消耗都应归零。余额可能延迟扣减，记录查询时点，不用标价推算实扣。

## 后台终端读不到钥匙串时

出现系统钥匙串错误 `-25308` 时，用已登录的 Mini 桌面执行同一份脚本，不用开 Colab 网页。先把下例的目录换成本单绝对路径。下例默认只查询，核对后把参数改成 `['run.sh', 'run']` 执行。只执行自己审过的文件，禁止在输出中打印凭据或授权链接。

```bash
ego-browser nodejs <<'JS'
const {spawnSync} = await import('node:child_process')
const r = spawnSync('/bin/bash', ['run.sh'], {
  cwd: '/tmp/本单目录', encoding: 'utf8', input: '',
  env: {...process.env, PATH: process.env.HOME + '/.local/bin:/usr/bin:/bin'}
})
console.log(r.status, r.stdout)
if (r.status !== 0) process.exitCode = 1
JS
```

执行环境中断或退出码异常时，优先从同一登录环境查会话并释放。更多参数见 Mini 的官方技能 colab-operator 和[官方命令说明](https://github.com/googlecolab/google-colab-cli)。
