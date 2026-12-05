import test from "node:test";
import assert from "node:assert/strict";
import {
  validateRelease,
  simulateRollout,
  findUpgradePath,
  isCompatible,
  rollbackStatus,
  BLOCK_REASONS,
} from "../src/validator.js";

const MATRIX = [
  { vendor: "dell", bios: "2.0.0", bmc: "1.7.0", nic: "5.3.0" },
  { vendor: "dell", bios: "2.1.0", bmc: "1.7.0", nic: "5.3.0" },
  { vendor: "dell", bios: "2.1.0", bmc: "1.8.0", nic: "5.3.0" },
  { vendor: "dell", bios: "2.1.0", bmc: "1.8.0", nic: "5.4.0" },
  { vendor: "hpe", bios: "2.0.0", bmc: "1.7.0", nic: "5.3.0" },
  { vendor: "hpe", bios: "2.1.0", bmc: "1.8.0", nic: "5.4.0" },
];

const TARGET = { bios: "2.1.0", bmc: "1.8.0", nic: "5.4.0" };

function makeNode(overrides = {}) {
  return {
    id: "node-1",
    vendor: "dell",
    drained: true,
    bmcHealthy: true,
    components: { bios: "2.0.0", bmc: "1.7.0", nic: "5.3.0" },
    rollbackImages: { bios: ["2.0.0"], bmc: ["1.7.0"], nic: ["5.3.0"] },
    ...overrides,
  };
}

function makeInput(nodes, extra = {}) {
  return {
    targetVersions: TARGET,
    compatibilityMatrix: MATRIX,
    batchSize: 2,
    nodes,
    ...extra,
  };
}

test("升级路径：逐组件推进且每个中间组合都在兼容矩阵中", () => {
  const path = findUpgradePath(
    { bios: "2.0.0", bmc: "1.7.0", nic: "5.3.0" },
    TARGET,
    "dell",
    MATRIX,
  );
  assert.ok(path);
  assert.equal(path.length, 3);
  for (const step of path) {
    assert.ok(isCompatible(step.combo, "dell", MATRIX));
  }
  assert.deepEqual(path.at(-1).combo, TARGET);
});

test("厂商隔离：hpe 缺少中间组合时 dell 路径不可复用", () => {
  const path = findUpgradePath(
    { bios: "2.0.0", bmc: "1.7.0", nic: "5.3.0" },
    TARGET,
    "hpe",
    MATRIX,
  );
  assert.equal(path, null);
});

test("组件不兼容：目标组合不在矩阵中 → 节点阻塞并列入危险组合", () => {
  const matrix = MATRIX.filter((e) => e.vendor !== "hpe");
  const report = validateRelease(makeInput([makeNode({ id: "hpe-1", vendor: "hpe" })], {
    compatibilityMatrix: matrix,
  }));
  assert.equal(report.batches.length, 0);
  assert.deepEqual(report.blockedNodes[0].reasons, [BLOCK_REASONS.INCOMPATIBLE_TARGET]);
  assert.ok(
    report.dangerousCombos.some(
      (c) => c.vendor === "hpe" && c.reason === "TARGET_NOT_IN_COMPATIBILITY_MATRIX",
    ),
  );
});

test("部分升级：只能推进部分组件时输出 partialUpgrades 与待升级组件", () => {
  // dell 矩阵中 nic 5.4.0 仅与 bmc 1.8.0 兼容；构造 nic 目标不可达的矩阵
  const matrix = MATRIX.filter(
    (e) => !(e.vendor === "dell" && e.nic === "5.4.0"),
  );
  const report = validateRelease(makeInput([makeNode()], { compatibilityMatrix: matrix }));
  assert.equal(report.partialUpgrades.length, 1);
  const partial = report.partialUpgrades[0];
  assert.deepEqual(partial.pendingComponents, ["nic"]);
  assert.deepEqual(partial.reachedCombo, { bios: "2.1.0", bmc: "1.8.0", nic: "5.3.0" });
  assert.equal(report.batches[0].nodes[0].partial, true);
});

test("未 drain 或 BMC 不健康的节点被阻塞", () => {
  const report = validateRelease(
    makeInput([
      makeNode({ id: "n1", drained: false }),
      makeNode({ id: "n2", bmcHealthy: false }),
    ]),
  );
  const reasons = Object.fromEntries(report.blockedNodes.map((b) => [b.nodeId, b.reasons]));
  assert.deepEqual(reasons.n1, [BLOCK_REASONS.NOT_DRAINED]);
  assert.deepEqual(reasons.n2, [BLOCK_REASONS.BMC_UNHEALTHY]);
});

test("不可回滚组合：目标组合不可回滚时节点阻塞并标记危险", () => {
  const report = validateRelease(
    makeInput([makeNode()], { nonRollbackable: [TARGET] }),
  );
  assert.deepEqual(report.blockedNodes[0].reasons, [BLOCK_REASONS.NON_ROLLBACKABLE_TARGET]);
  assert.ok(report.dangerousCombos.some((c) => c.reason === "TARGET_NON_ROLLBACKABLE"));
});

test("缺少回滚镜像的节点被阻塞，回滚条件中列出缺失项", () => {
  const node = makeNode({ rollbackImages: { bios: ["2.0.0"], bmc: [], nic: ["5.3.0"] } });
  const report = validateRelease(makeInput([node]));
  assert.deepEqual(report.blockedNodes[0].reasons, [BLOCK_REASONS.MISSING_ROLLBACK_IMAGE]);
  assert.equal(report.rollbackConditions.length, 1);
  assert.equal(report.rollbackConditions[0].rollbackPossible, false);
  assert.deepEqual(report.rollbackConditions[0].unmetConditions, [
    "MISSING_ROLLBACK_IMAGE:bmc",
  ]);
});

test("回滚条件：BMC 不健康时回滚不可能", () => {
  const node = makeNode({ bmcHealthy: false });
  const status = rollbackStatus(node, TARGET, []);
  assert.equal(status.possible, false);
  assert.ok(status.reasons.includes("BMC_UNHEALTHY"));
});

test("批次计算：按厂商与节点 ID 排序并按 batchSize 分批", () => {
  const nodes = [
    makeNode({ id: "d2" }),
    makeNode({ id: "d1" }),
    makeNode({
      id: "h1",
      vendor: "hpe",
      components: { bios: "2.1.0", bmc: "1.8.0", nic: "5.3.0" },
      rollbackImages: { bios: ["2.1.0"], bmc: ["1.8.0"], nic: ["5.3.0"] },
    }),
  ];
  const report = validateRelease(makeInput(nodes, { batchSize: 2 }));
  assert.equal(report.batches.length, 2);
  assert.deepEqual(
    report.batches[0].nodes.map((n) => n.nodeId),
    ["d1", "d2"],
  );
  assert.deepEqual(
    report.batches[1].nodes.map((n) => n.nodeId),
    ["h1"],
  );
});

test("节点恢复：升级失败但回滚条件满足 → recovered，滚动继续", () => {
  const nodes = [makeNode({ id: "n1" }), makeNode({ id: "n2" })];
  const report = validateRelease(makeInput(nodes, { batchSize: 1 }));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const result = simulateRollout(report, byId, {
    shouldFail: (nodeId) => nodeId === "n1",
  });
  assert.equal(result.status, "completed");
  assert.equal(result.events[0].status, "recovered");
  assert.equal(result.events[1].status, "upgraded");
});

test("批次中断：失败节点无法回滚 → 中断，后续批次全部 skipped", () => {
  const stuck = makeNode({ id: "n1", bmcHealthy: true });
  const nodes = [stuck, makeNode({ id: "n2" }), makeNode({ id: "n3" })];
  const report = validateRelease(makeInput(nodes, { batchSize: 1 }));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  // 模拟 n1 在失败后 BMC 失联：回滚检查看到不健康 BMC
  byId.set("n1", { ...stuck, bmcHealthy: false });
  const result = simulateRollout(report, byId, {
    shouldFail: (nodeId) => nodeId === "n1",
  });
  assert.equal(result.status, "interrupted");
  assert.equal(result.events[0].status, "failed-unrecoverable");
  assert.ok(result.events[0].rollbackBlockedBy.includes("BMC_UNHEALTHY"));
  assert.deepEqual(
    result.events.slice(1).map((e) => e.status),
    ["skipped", "skipped"],
  );
});

test("已是目标版本的节点不占用批次", () => {
  const done = makeNode({ id: "done", components: { ...TARGET } });
  const report = validateRelease(makeInput([done, makeNode({ id: "n1" })]));
  assert.equal(report.summary.eligibleNodes, 1);
  assert.deepEqual(
    report.batches.flatMap((b) => b.nodes.map((n) => n.nodeId)),
    ["n1"],
  );
});
