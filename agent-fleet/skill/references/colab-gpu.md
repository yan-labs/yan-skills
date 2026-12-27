# Colab GPU（Mini）

会员赠额设硬超时跑，完后释放并回读归零。
`ram://32768`（16MiB 防落盘）存 `--config "$state"`→`colab usage|sessions`→`new -s "$job" --gpu T4|L4|A100`→`upload|exec|download`→`stop -s "$job"`（禁 `--all`）→归零后 `diskutil eject`。`-25308` 用 `ego-browser nodejs`。
