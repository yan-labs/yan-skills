# Colab GPU（Mini）

用会员赠额设硬超时跑，完后用 `colab stop -s "$job"`（禁用 `--all` 防误停）释放并回读确认归零。凭据只存 16 MiB 内存卷（`ram://32768`，传 `--config "$state"`），不落普通磁盘，确认归零后 `diskutil eject`。遇 `-25308` 钥匙串错误改用 `ego-browser nodejs`。
