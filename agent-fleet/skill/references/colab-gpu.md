# Colab GPU（Mini）

用会员赠额跑，设硬超时，完后释放回读确认归零（防空耗额度）。
16 MiB 内存卷（`ram://32768`，不用普通盘防凭据落盘）存 `--config "$state"`→`colab usage`/`sessions`→`new -s "$job" --gpu T4|L4|A100`→`upload`/`exec`/`download`→`stop -s "$job"`（禁 `--all` 防停错任务）→验归零 `diskutil eject`。`-25308` 用 `ego-browser nodejs`。
