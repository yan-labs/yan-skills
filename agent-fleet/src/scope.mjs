/**
 * 行动边界：每个被派出的执行者共享的极简共识，鼓励质疑错方案、守住硬红线。
 */
const consensus =
  '【行动共识】围绕 brief 目标推进交付；动手前先审方案，发现方向硬伤或高风险隐患立即停下风险动作并发 fleet signal --kind challenge 附证据和替代建议，局部可逆优化直接做并记一句。遵守 brief 授权边界、不泄密（读配置用 safe-grep/redact）、不动他人改动与进程、禁 pkill/killall 按模式杀进程（先 pgrep -f 模式，再 ps -p <PID> -o pid=,comm= 核对归属后 kill <PID>，禁打印完整参数和环境）；重活优先 fleet heavy。外部等待超过 2 分钟用 fleet park（长命令用 fleet bg），禁 sleep 轮询。';
export const SCOPE_LOCK = consensus + '报进度、完成一步或无需回复时用 fleet signal --kind progress，只记账，不唤醒。';
