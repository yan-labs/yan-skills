## 许愿式高目标
面向终局追求数量级提升，按任务类型挑选相关目标，自己找路径；不相关的目标不强求。

- make this 100x faster
  先测基线和瓶颈画像，按数量级探索算法、数据结构、批量化、缓存、消除无用工作或架构改进；给出实测前后数字，不靠堆机器。
- delete half the codebase without breaking anything
  找死代码、重复实现、过度抽象及可用标准库或现有依赖替代的部分；每次删除用测试或调用链证据证明不破坏行为，分小 PR 交付。
- turn every bug we've ever fixed into a property test
  从 git 历史和 issue 找修过的 bug，按语言选择 fast-check、hypothesis、jqwik 等性质测试；先在修复前提交验证能抓到问题。
- find all implicit invariants, formally prove them or find counterexamples
  列出数据一致性、顺序、幂等、权限和边界等隐含不变量；能形式化的用断言、类型或模型检查证明，不能证明的寻找反例并报告。

高目标是方向不是许可：遵守 brief 授权、红线、TEST 先行、生产只走流水线和独立复核；不造假数字、不删测试。
