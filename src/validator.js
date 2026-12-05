const COMPONENTS = ["bios", "bmc", "nic"];

export const BLOCK_REASONS = {
  NOT_DRAINED: "NOT_DRAINED",
  BMC_UNHEALTHY: "BMC_UNHEALTHY",
  INCOMPATIBLE_TARGET: "INCOMPATIBLE_TARGET",
  MISSING_ROLLBACK_IMAGE: "MISSING_ROLLBACK_IMAGE",
  NON_ROLLBACKABLE_TARGET: "NON_ROLLBACKABLE_TARGET",
};

function comboKey(combo) {
  return COMPONENTS.map((c) => combo[c]).join("|");
}

function normalizeCombo(combo) {
  return {
    bios: combo.bios,
    bmc: combo.bmc,
    nic: combo.nic,
  };
}

function matrixEntryMatchesVendor(entry, vendor) {
  return entry.vendor === undefined || entry.vendor === "*" || entry.vendor === vendor;
}

export function isCompatible(combo, vendor, matrix) {
  const key = comboKey(combo);
  return matrix.some(
    (entry) => matrixEntryMatchesVendor(entry, vendor) && comboKey(entry) === key,
  );
}

export function isNonRollbackable(combo, nonRollbackable) {
  const key = comboKey(combo);
  return (nonRollbackable ?? []).some((entry) => comboKey(entry) === key);
}

/**
 * 广度优先搜索从当前组合到目标组合的升级路径。
 * 每一步只变更一个组件，且每个中间组合都必须在兼容矩阵中。
 * 返回步骤数组 [{component, from, to, combo}]，不可达时返回 null。
 */
export function findUpgradePath(current, target, vendor, matrix) {
  const start = normalizeCombo(current);
  const goal = normalizeCombo(target);
  if (comboKey(start) === comboKey(goal)) return [];
  if (!isCompatible(goal, vendor, matrix)) return null;

  const visited = new Set([comboKey(start)]);
  const queue = [{ combo: start, steps: [] }];

  while (queue.length > 0) {
    const { combo, steps } = queue.shift();
    for (const component of COMPONENTS) {
      if (combo[component] === goal[component]) continue;
      const next = { ...combo, [component]: goal[component] };
      const key = comboKey(next);
      if (visited.has(key)) continue;
      if (!isCompatible(next, vendor, matrix)) continue;
      const nextSteps = [
        ...steps,
        { component, from: combo[component], to: goal[component], combo: next },
      ];
      if (key === comboKey(goal)) return nextSteps;
      visited.add(key);
      queue.push({ combo: next, steps: nextSteps });
    }
  }
  return null;
}

/**
 * 部分升级：当完整目标不可达时，计算能向目标推进的最远兼容组合。
 * 返回 { combo, steps, pendingComponents }，完全无法推进时返回 null。
 */
export function findPartialUpgrade(current, target, vendor, matrix) {
  const start = normalizeCombo(current);
  const goal = normalizeCombo(target);
  const visited = new Set([comboKey(start)]);
  const queue = [{ combo: start, steps: [] }];
  let best = null;

  const distance = (combo) =>
    COMPONENTS.filter((c) => combo[c] !== goal[c]).length;

  while (queue.length > 0) {
    const { combo, steps } = queue.shift();
    if (steps.length > 0 && (best === null || distance(combo) < distance(best.combo))) {
      best = { combo, steps };
    }
    for (const component of COMPONENTS) {
      if (combo[component] === goal[component]) continue;
      const next = { ...combo, [component]: goal[component] };
      const key = comboKey(next);
      if (visited.has(key)) continue;
      if (!isCompatible(next, vendor, matrix)) continue;
      visited.add(key);
      queue.push({ combo: next, steps: [...steps, { component, from: combo[component], to: goal[component], combo: next }] });
    }
  }

  if (best === null) return null;
  return {
    combo: best.combo,
    steps: best.steps,
    pendingComponents: COMPONENTS.filter((c) => best.combo[c] !== goal[c]),
  };
}

/**
 * 回滚条件：BMC 必须健康（回滚通道依赖 BMC），
 * 每个组件的回滚镜像必须存在，且当前所在组合不属于不可回滚组合。
 */
export function rollbackStatus(node, combo, nonRollbackable) {
  const reasons = [];
  if (!node.bmcHealthy) reasons.push("BMC_UNHEALTHY");
  for (const component of COMPONENTS) {
    const images = node.rollbackImages?.[component] ?? [];
    if (!images.includes(node.components[component])) {
      reasons.push(`MISSING_ROLLBACK_IMAGE:${component}`);
    }
  }
  if (isNonRollbackable(combo, nonRollbackable)) reasons.push("NON_ROLLBACKABLE_COMBO");
  return { possible: reasons.length === 0, reasons };
}

function validateInput(input) {
  const errors = [];
  if (!input || typeof input !== "object") errors.push("input must be an object");
  if (!Array.isArray(input?.nodes)) errors.push("nodes must be an array");
  if (!Array.isArray(input?.compatibilityMatrix)) {
    errors.push("compatibilityMatrix must be an array");
  }
  for (const c of COMPONENTS) {
    if (!input?.targetVersions?.[c]) errors.push(`targetVersions.${c} is required`);
  }
  if (errors.length > 0) throw new Error(`invalid input: ${errors.join("; ")}`);
}

/**
 * 主入口：校验发布并计算批次计划。
 * 返回 { batches, blockedNodes, dangerousCombos, partialUpgrades, rollbackConditions, summary }。
 */
export function validateRelease(input) {
  validateInput(input);
  const {
    nodes,
    targetVersions,
    compatibilityMatrix,
    nonRollbackable = [],
    batchSize = 1,
  } = input;
  const target = normalizeCombo(targetVersions);

  const vendors = [...new Set(nodes.map((n) => n.vendor))];
  const dangerousCombos = [];
  for (const vendor of vendors) {
    if (!isCompatible(target, vendor, compatibilityMatrix)) {
      dangerousCombos.push({
        vendor,
        combo: target,
        reason: "TARGET_NOT_IN_COMPATIBILITY_MATRIX",
      });
    }
  }
  if (isNonRollbackable(target, nonRollbackable)) {
    dangerousCombos.push({ vendor: "*", combo: target, reason: "TARGET_NON_ROLLBACKABLE" });
  }

  const blockedNodes = [];
  const partialUpgrades = [];
  const rollbackConditions = [];
  const eligible = [];

  for (const node of nodes) {
    const current = normalizeCombo(node.components);
    if (comboKey(current) === comboKey(target)) continue;

    const block = (reasons) => blockedNodes.push({ nodeId: node.id, vendor: node.vendor, reasons });

    if (!node.drained) {
      block([BLOCK_REASONS.NOT_DRAINED]);
      continue;
    }
    if (!node.bmcHealthy) {
      block([BLOCK_REASONS.BMC_UNHEALTHY]);
      continue;
    }

    const path = findUpgradePath(current, target, node.vendor, compatibilityMatrix);
    if (path === null) {
      const partial = findPartialUpgrade(current, target, node.vendor, compatibilityMatrix);
      if (partial !== null && !isNonRollbackable(partial.combo, nonRollbackable)) {
        const rollback = rollbackStatus(node, partial.combo, nonRollbackable);
        if (rollback.possible) {
          partialUpgrades.push({
            nodeId: node.id,
            vendor: node.vendor,
            steps: partial.steps,
            reachedCombo: partial.combo,
            pendingComponents: partial.pendingComponents,
          });
          eligible.push({ node, steps: partial.steps, partial: true });
          continue;
        }
      }
      block([BLOCK_REASONS.INCOMPATIBLE_TARGET]);
      continue;
    }

    if (isNonRollbackable(target, nonRollbackable)) {
      block([BLOCK_REASONS.NON_ROLLBACKABLE_TARGET]);
      continue;
    }

    const rollback = rollbackStatus(node, target, nonRollbackable);
    rollbackConditions.push({
      nodeId: node.id,
      targetCombo: target,
      rollbackPossible: rollback.possible,
      conditions: [
        "BMC 保持健康（回滚通道依赖 BMC）",
        ...COMPONENTS.map(
          (c) => `${c} 回滚镜像 ${node.components[c]} 可用`,
        ),
      ],
      unmetConditions: rollback.reasons,
    });
    if (!rollback.possible) {
      block(rollback.reasons.map((r) =>
        r.startsWith("MISSING_ROLLBACK_IMAGE") ? BLOCK_REASONS.MISSING_ROLLBACK_IMAGE : r,
      ));
      continue;
    }

    eligible.push({ node, steps: path, partial: false });
  }

  eligible.sort((a, b) =>
    a.node.vendor === b.node.vendor
      ? String(a.node.id).localeCompare(String(b.node.id))
      : String(a.node.vendor).localeCompare(String(b.node.vendor)),
  );

  const batches = [];
  for (let i = 0; i < eligible.length; i += batchSize) {
    batches.push({
      batch: batches.length + 1,
      nodes: eligible.slice(i, i + batchSize).map(({ node, steps, partial }) => ({
        nodeId: node.id,
        vendor: node.vendor,
        partial,
        steps,
      })),
    });
  }

  return {
    targetVersions: target,
    batches,
    blockedNodes,
    dangerousCombos,
    partialUpgrades,
    rollbackConditions,
    summary: {
      totalNodes: nodes.length,
      eligibleNodes: eligible.length,
      blockedNodes: blockedNodes.length,
      partialUpgrades: partialUpgrades.length,
      batches: batches.length,
    },
  };
}

/**
 * 干跑模拟：按批次顺序执行计划，不触碰真实固件。
 * shouldFail(nodeId, step) 返回 true 时该节点升级失败：
 *   - 满足回滚条件 → 节点标记 recovered，继续；
 *   - 否则批次中断，当前批次剩余节点与后续批次全部 skipped。
 */
export function simulateRollout(plan, nodesById, { shouldFail = () => false, nonRollbackable = [] } = {}) {
  const events = [];
  let interrupted = false;

  for (const batch of plan.batches) {
    for (const entry of batch.nodes) {
      const node = nodesById.get(entry.nodeId) ?? nodesById[entry.nodeId];
      if (interrupted) {
        events.push({ batch: batch.batch, nodeId: entry.nodeId, status: "skipped" });
        continue;
      }
      const failedStep = entry.steps.find((step) => shouldFail(entry.nodeId, step));
      if (!failedStep) {
        events.push({ batch: batch.batch, nodeId: entry.nodeId, status: "upgraded" });
        continue;
      }
      const rollback = rollbackStatus(node, failedStep.combo, nonRollbackable);
      if (rollback.possible) {
        events.push({
          batch: batch.batch,
          nodeId: entry.nodeId,
          status: "recovered",
          failedStep,
          rollback: "rolled-back-to-previous-images",
        });
      } else {
        events.push({
          batch: batch.batch,
          nodeId: entry.nodeId,
          status: "failed-unrecoverable",
          failedStep,
          rollbackBlockedBy: rollback.reasons,
        });
        interrupted = true;
      }
    }
  }

  return {
    status: interrupted ? "interrupted" : "completed",
    events,
  };
}
