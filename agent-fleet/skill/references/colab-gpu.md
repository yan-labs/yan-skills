# 在 Mac Mini 上用 Colab 跑 GPU 任务

显卡能加速的渲染、训练或批量计算优先用 Colab。只上传获准离开本机的输入。普通编译和测试仍按原分工执行。

**只用会员赠额，不买额外计算单元，不改订阅。每单必须设总时长硬超时。无论成功、失败还是超时，都必须立即释放并回读。**

## 先查额度，再选卡

用官方 `colab usage` 查余额、每小时总消耗和活动实例数，用 `colab sessions` 查服务端会话。额度来源不明或不够就停。查不到钥匙串时按下文从 Mini 已登录的桌面运行，别重新授权、导出凭据或挂载云盘。

用 `colab new --help` 查工具支持的型号，账号可选项看 Colab 的「更改运行时类型」。小任务先选 T4 或 L4。显存或吞吐不足再按授权选 A100、G4 或 H100，库存以实际申请为准。必须写准确型号，不能假定拼错会报错。申请前后各查一次 `colab usage`，多单并行时总速率不能当作单卡费率。A100 高内存规格可在申请时加 `--high-mem`。

## 一次任务从申请到释放

以下 Bash 示例在专属工作目录运行。准备 `input.zip` 和 `job.py`，让 Python 脚本读取 `/content/input.zip`，把结果写到 `/content/result.zip`。先核对余额和会话，再按任务调整 600 秒总上限。命令自带的 `--timeout` 只管连续无输出的时间。

```bash
set -eu
export job="gpu-$(uuidgen)" card=T4
echo "$job"
cleanup() {
  timeout 30 colab stop -s "$job" || echo "释放未确认，按会话名核查"
  timeout 20 colab sessions || echo "会话列表未知，必须复查"
  timeout 20 colab usage || echo "消耗状态未知，必须复查"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
timeout -k 10 600 bash -ec '
  colab new -s "$job" --gpu "$card"
  colab usage
  colab upload -s "$job" input.zip /content/input.zip
  colab exec -s "$job" --timeout 120 -f job.py
  colab download -s "$job" /content/result.zip result.zip
'
```

先核对服务端列表里已无本单，再校验下载文件。若本单还在，立即按原名重试 `colab stop -s "$job"` 并回读。禁止 `--all`。只有本单在跑时，结束后实例数和每小时消耗都应归零。余额可能延迟扣减，记录查询时点，不用标价推算实扣。

## 后台终端读不到钥匙串时

出现系统钥匙串错误 `-25308` 时，用已登录的 Mini 桌面执行同一份脚本，不用开 Colab 网页。先把下例的目录换成本单绝对路径。首次让 `run.sh` 只执行余额和会话查询，核对后再运行任务脚本。只执行自己审过的文件，禁止在输出中打印凭据或授权链接。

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

执行环境中断或退出码异常时，优先从同一登录环境查会话并释放。更多参数见 Mini 的 `colab skill` 和[官方命令说明](https://github.com/googlecolab/google-colab-cli)。
