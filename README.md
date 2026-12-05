# firmware-version-rollout-validator

验证节点池固件（BIOS / BMC / 网卡）滚动升级的发布计划：根据节点、组件版本、兼容矩阵、drain 状态、BMC 健康和回滚镜像，计算每批可升级节点与顺序，并输出危险组合、阻塞节点和回滚条件。

> **重要：本工具只做规划与校验，不更新真实固件。** 它不连接 BMC、不刷写任何设备；`simulateRollout` 也仅是干跑（dry-run）模拟，用于评估失败与中断场景。

## 环境

- Node.js >= 24.16.0，无第三方依赖。

## 使用

```bash
node src/cli.js examples/input.json   # 输出 JSON 报告；存在危险组合或阻塞节点时退出码为 1
node --test                           # 运行全部测试
```

## 输入格式

```json
{
  "targetVersions": { "bios": "2.1.0", "bmc": "1.8.0", "nic": "5.4.0" },
  "batchSize": 2,
  "compatibilityMatrix": [
    { "vendor": "dell", "bios": "2.1.0", "bmc": "1.8.0", "nic": "5.4.0" }
  ],
  "nonRollbackable": [
    { "bios": "2.1.0", "bmc": "1.7.0", "nic": "5.4.0" }
  ],
  "nodes": [
    {
      "id": "node-a1",
      "vendor": "dell",
      "drained": true,
      "bmcHealthy": true,
      "components": { "bios": "2.0.0", "bmc": "1.7.0", "nic": "5.3.0" },
      "rollbackImages": { "bios": ["2.0.0"], "bmc": ["1.7.0"], "nic": ["5.3.0"] }
    }
  ]
}
```

- `compatibilityMatrix`：兼容的组件版本组合；`vendor` 省略或为 `"*"` 时适用于所有厂商，否则按厂商隔离。
- `nonRollbackable`：一旦进入即不可回滚的组合（如某些 BIOS 防回滚策略）。
- `rollbackImages`：节点上可用的各组件回滚镜像版本。

## 输出报告

- `batches`：按厂商 + 节点 ID 排序、按 `batchSize` 分批的升级计划；每个节点带逐组件升级步骤（每个中间组合都经过兼容矩阵校验）。
- `blockedNodes`：阻塞节点及原因（`NOT_DRAINED`、`BMC_UNHEALTHY`、`INCOMPATIBLE_TARGET`、`MISSING_ROLLBACK_IMAGE`、`NON_ROLLBACKABLE_TARGET`）。
- `dangerousCombos`：危险组合（目标组合不在某厂商兼容矩阵中、目标组合不可回滚）。
- `partialUpgrades`：完整目标不可达时的部分升级方案，含已到达组合与待升级组件。
- `rollbackConditions`：每个节点的回滚条件（BMC 保持健康、各组件回滚镜像可用）及未满足项。

## 回滚与中断语义

- 回滚依赖 BMC：BMC 不健康的节点一律阻塞；升级中 BMC 失联则回滚不可能。
- `simulateRollout(plan, nodesById, { shouldFail })` 干跑模拟：节点失败但满足回滚条件 → 标记 `recovered` 并继续；无法回滚 → 批次中断，当前批次剩余节点与后续批次全部 `skipped`，整体状态 `interrupted`。

## 测试

`node --test` 覆盖：组件不兼容、厂商矩阵隔离、部分升级、不可回滚组合、缺失回滚镜像、节点恢复、批次中断、批次排序与已达标节点跳过。
