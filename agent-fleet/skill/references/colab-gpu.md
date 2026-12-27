# Colab GPU（Mini）

用会员赠额设硬超时运行。凭据只存 16 MiB 内存卷（`ram://32768`，传 `--config "$state"`），不写普通磁盘。依次跑 `colab usage`、`new -s "$job" --gpu T4`、`upload`、`exec`、`download`，跑完用 `colab stop -s "$job"` 释放（禁用 `--all`），回读确认归零后再跑 `diskutil eject`。
