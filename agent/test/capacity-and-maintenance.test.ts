import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ContextCapacityExceededError,
  ContextEngine,
  ContextMaintenanceStaleError,
  InMemoryContextStore,
  InvalidContextCapacityPolicyError,
  JsonContextStore,
  MAX_COMPACTION_SUMMARY_BYTES,
  MonotonicIdGenerator,
  ScriptedModelProvider,
  StoreConflictError,
  Utf8ContextSizer,
  planContextCompaction,
  validateContextCapacityPolicy,
  type ContextBlock,
  type ContextCapacityPolicy,
  type ContextMeasurement,
  type ProviderMessage,
} from "../src/index.js";
import { startedRoot, TestClock } from "./helpers.js";

const temporaryDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true })),
  );
});

const BASE_POLICY: ContextCapacityPolicy = {
  maxInputUnits: 1_000,
  maintenanceThresholdUnits: 700,
  targetAfterCompactionUnits: 400,
  reservedOutputUnits: 50,
  reservedInterventionUnits: 20,
  minRecentUserMessages: 1,
  minimumCandidateUnits: 1,
  maxCompactionPassesPerRunBranchInvocation: 2,
};

function measured(
  blocks: readonly ContextBlock[],
  values: readonly number[],
): ContextMeasurement {
  return {
    sizerId: "test-units",
    totalUnits: values.reduce((sum, value) => sum + value, 0),
    blockUnits: blocks.map((block, index) => ({
      blockId: block.id,
      units: values[index] ?? 0,
    })),
  };
}

function user(id: string, content = id): ContextBlock {
  return {
    id,
    kind: "user-message",
    content,
    origin: { kind: "external-input", source: "test" },
    createdAt: 1,
  };
}

function assistant(id: string): ContextBlock {
  return {
    id,
    kind: "assistant-message",
    content: id,
    origin: { kind: "model-call", modelCallId: `call-${id}` },
    createdAt: 1,
  };
}

describe("Context sizing and deterministic Compaction planning", () => {
  it("measures ASCII, Chinese, and emoji with stable integer UTF-8 units", async () => {
    const sizer = new Utf8ContextSizer();
    const contents = ["abc", "中文", "😀"];
    const blocks = [
      user("ascii", contents[0]),
      user("chinese", contents[1]),
      user("emoji", contents[2]),
    ];
    const messages: ProviderMessage[] = blocks.map((block, index) => ({
      role: "user",
      content: contents[index] ?? "",
      sourceBlockIds: [block.id],
    }));
    const first = await sizer.measure({
      revisionId: "revision",
      messages,
      blocks,
    });
    const second = await sizer.measure({
      revisionId: "revision",
      messages,
      blocks,
    });
    expect(first).toEqual(second);
    expect(first.blockUnits.map((item) => item.units)).toEqual([15, 16, 15]);
    expect(first.totalUnits).toBe(46);
  });

  it.each([
    { ...BASE_POLICY, maxInputUnits: 0 },
    { ...BASE_POLICY, maintenanceThresholdUnits: 1_000 },
    { ...BASE_POLICY, targetAfterCompactionUnits: 700 },
    { ...BASE_POLICY, reservedOutputUnits: Number.NaN },
    { ...BASE_POLICY, minRecentUserMessages: -1 },
  ])("rejects invalid Policy %#", (policy) => {
    expect(() => validateContextCapacityPolicy(policy)).toThrow(
      InvalidContextCapacityPolicyError,
    );
  });

  it("returns not-needed below threshold and a deterministic maximum range above it", () => {
    const blocks = [
      user("u1"),
      assistant("a1"),
      user("u2"),
      assistant("a2"),
      user("recent"),
    ];
    expect(
      planContextCompaction({
        blocks,
        measurement: measured(blocks, [10, 10, 10, 10, 10]),
        policy: {
          ...BASE_POLICY,
          maintenanceThresholdUnits: 200,
          targetAfterCompactionUnits: 100,
        },
      }).kind,
    ).toBe("not-needed");
    const plan = planContextCompaction({
      blocks,
      measurement: measured(blocks, [100, 100, 100, 100, 400]),
      policy: { ...BASE_POLICY, maintenanceThresholdUnits: 600 },
    });
    expect(plan).toMatchObject({
      kind: "planned",
      range: { fromBlockId: "u1", throughBlockId: "a2" },
      sourceBlockIds: ["u1", "a1", "u2", "a2"],
      estimatedCandidateUnits: 400,
    });
  });

  it("never crosses protected Blocks and uses earlier range as the equal-size tie break", () => {
    const protectedBlock: ContextBlock = {
      id: "steer",
      kind: "steer",
      steerId: "steer-id",
      content: "protected",
      origin: { kind: "applied-steer", safePointId: "safe" },
      createdAt: 1,
    };
    const blocks = [
      user("first"),
      assistant("first-a"),
      protectedBlock,
      user("second"),
      assistant("second-a"),
    ];
    const plan = planContextCompaction({
      blocks,
      measurement: measured(blocks, [100, 100, 1, 100, 100]),
      policy: {
        ...BASE_POLICY,
        maintenanceThresholdUnits: 100,
        minRecentUserMessages: 0,
      },
    });
    expect(plan).toMatchObject({
      kind: "planned",
      sourceBlockIds: ["first", "first-a"],
    });
  });

  it("keeps a multi-Tool Call protocol batch whole", () => {
    const call = (id: string): ContextBlock => ({
      id: `block-${id}`,
      kind: "tool-call",
      callId: id,
      toolName: "lookup",
      arguments: {},
      toolRevision: "1",
      origin: { kind: "model-call", modelCallId: "batch" },
      createdAt: 1,
    });
    const result = (id: string): ContextBlock => ({
      id: `result-${id}`,
      kind: "tool-result",
      callId: id,
      observationId: `observation-${id}`,
      resultKind: "success",
      origin: {
        kind: "tool-binding",
        branchId: "branch",
        effect: { kind: "unknown", reason: "planner-fixture" },
      },
      createdAt: 1,
    });
    const blocks = [
      user("old"),
      call("a"),
      call("b"),
      result("a"),
      result("b"),
      user("recent"),
    ];
    const plan = planContextCompaction({
      blocks,
      measurement: measured(blocks, [20, 20, 20, 20, 20, 500]),
      policy: { ...BASE_POLICY, maintenanceThresholdUnits: 600 },
    });
    expect(plan).toMatchObject({
      kind: "planned",
      sourceBlockIds: ["old", "block-a", "block-b", "result-a", "result-b"],
    });
  });

  it("returns blocked when the recent window or minimum candidate prevents maintenance", () => {
    const blocks = [user("only-user")];
    expect(
      planContextCompaction({
        blocks,
        measurement: measured(blocks, [800]),
        policy: BASE_POLICY,
      }),
    ).toMatchObject({ kind: "blocked", reason: "recent-window-too-large" });
    const two = [user("old"), user("recent")];
    expect(
      planContextCompaction({
        blocks: two,
        measurement: measured(two, [100, 800]),
        policy: { ...BASE_POLICY, minimumCandidateUnits: 101 },
      }),
    ).toMatchObject({ kind: "blocked", reason: "candidate-too-small" });
  });
});

describe("two-stage Context Maintenance and hard gate", () => {
  function maintenanceFixture() {
    const store = new InMemoryContextStore();
    const provider = new ScriptedModelProvider();
    const engine = new ContextEngine({
      store,
      provider,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    return { store, provider, engine };
  }

  const forcePolicy: ContextCapacityPolicy = {
    maxInputUnits: 1_000,
    maintenanceThresholdUnits: 2,
    targetAfterCompactionUnits: 1,
    reservedOutputUnits: 0,
    reservedInterventionUnits: 0,
    minRecentUserMessages: 0,
    minimumCandidateUnits: 1,
    maxCompactionPassesPerRunBranchInvocation: 2,
  };

  it("begins idempotently, commits Compaction, and invalidates continuation ancestry", async () => {
    const { engine } = maintenanceFixture();
    const root = await startedRoot(engine);
    const first = await engine.beginContextMaintenance({
      branchId: root.branchId,
      policy: forcePolicy,
      requestId: "begin-maintenance",
    });
    expect(first.kind).toBe("planned");
    expect(
      await engine.beginContextMaintenance({
        branchId: root.branchId,
        policy: forcePolicy,
        requestId: "begin-maintenance",
      }),
    ).toEqual(first);
    if (first.kind !== "planned") throw new Error("expected plan");
    const committed = await engine.commitContextMaintenance({
      attemptId: first.attempt.id,
      summary: "Retained historical goal and conclusion.",
      generatorIdentity: "test-generator-v1",
    });
    expect(committed.compactionRevision.operation.kind).toBe("compaction");
    expect((await engine.getBranch(root.branchId)).contextRevisionId).toBe(
      committed.currentRevision.id,
    );
    const prepared = await engine.prepareModelCall(root.branchId);
    expect(prepared.providerContinuation).toBeNull();
  });

  it("rejects stale commit and leaves the newer Branch Context unchanged", async () => {
    const { engine } = maintenanceFixture();
    const root = await startedRoot(engine);
    const decision = await engine.beginContextMaintenance({
      branchId: root.branchId,
      policy: forcePolicy,
      requestId: "stale-begin",
    });
    if (decision.kind !== "planned") throw new Error("expected plan");
    const prepared = await engine.prepareModelCall(root.branchId);
    const advanced = await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: { content: "newer Context" },
    });
    await expect(
      engine.commitContextMaintenance({
        attemptId: decision.attempt.id,
        summary: "stale summary",
        generatorIdentity: "test-generator-v1",
      }),
    ).rejects.toBeInstanceOf(ContextMaintenanceStaleError);
    expect((await engine.getBranch(root.branchId)).contextRevisionId).toBe(
      advanced.branch.contextRevisionId,
    );
  });

  it("records failed/cancelled generation without changing Branch", async () => {
    const { engine } = maintenanceFixture();
    const root = await startedRoot(engine);
    const decision = await engine.beginContextMaintenance({
      branchId: root.branchId,
      policy: forcePolicy,
      requestId: "failed-begin",
    });
    if (decision.kind !== "planned") throw new Error("expected plan");
    const before = await engine.getBranch(root.branchId);
    await engine.failContextMaintenance({
      attemptId: decision.attempt.id,
      error: { name: "GeneratorError", message: "offline" },
    });
    expect(
      await engine.getContextMaintenanceCompletion(decision.attempt.id),
    ).toMatchObject({
      status: "failed",
      failure: { message: "offline" },
    });
    expect(await engine.getBranch(root.branchId)).toEqual(before);

    const retry = await engine.beginContextMaintenance({
      branchId: root.branchId,
      policy: forcePolicy,
      requestId: "cancelled-begin",
    });
    if (retry.kind !== "planned") throw new Error("expected retry plan");
    await engine.failContextMaintenance({
      attemptId: retry.attempt.id,
      error: { name: "AbortError", message: "cancelled", code: "CANCELLED" },
    });
    expect(
      await engine.getContextMaintenanceCompletion(retry.attempt.id),
    ).toMatchObject({ status: "cancelled" });
    expect(await engine.getBranch(root.branchId)).toEqual(before);
  });

  it("rejects an oversized summary without changing Context", async () => {
    const { engine } = maintenanceFixture();
    const root = await startedRoot(engine);
    const decision = await engine.beginContextMaintenance({
      branchId: root.branchId,
      policy: forcePolicy,
      requestId: "large-summary-begin",
    });
    if (decision.kind !== "planned") throw new Error("expected plan");
    const before = await engine.getBranch(root.branchId);
    await expect(
      engine.commitContextMaintenance({
        attemptId: decision.attempt.id,
        summary: "x".repeat(MAX_COMPACTION_SUMMARY_BYTES + 1),
        generatorIdentity: "test-generator-v1",
      }),
    ).rejects.toBeInstanceOf(Error);
    expect(await engine.getBranch(root.branchId)).toEqual(before);
    expect(
      await engine.getContextMaintenanceCompletion(decision.attempt.id),
    ).toBeNull();
  });

  it("delivers after-compaction Reminder once in the same commit", async () => {
    const { engine, store } = maintenanceFixture();
    const root = await startedRoot(engine);
    const reminder = await engine.scheduleReminder({
      runId: root.runId,
      content: "Review the compacted history.",
      authority: "developer",
      trigger: { kind: "after-compaction" },
      placement: { kind: "tail" },
      lifetime: { kind: "sticky" },
    });
    const decision = await engine.beginContextMaintenance({
      branchId: root.branchId,
      policy: forcePolicy,
      requestId: "reminder-begin",
    });
    if (decision.kind !== "planned") throw new Error("expected plan");
    const result = await engine.commitContextMaintenance({
      attemptId: decision.attempt.id,
      summary: "compact history",
      generatorIdentity: "test-generator-v1",
    });
    expect(result.deliveredReminderIds).toEqual([reminder.id]);
    expect(
      (await store.exportSnapshot()).reminderDeliveries.filter(
        (delivery) => delivery.reminderId === reminder.id,
      ),
    ).toHaveLength(1);
  });

  it("persists Attempt/Completion across JSON reopen", async () => {
    const directory = await mkdtemp(join(tmpdir(), "maintenance-reopen-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const first = new ContextEngine({
      store: await JsonContextStore.open(file),
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(first);
    const decision = await first.beginContextMaintenance({
      branchId: root.branchId,
      policy: forcePolicy,
      requestId: "json-begin",
    });
    if (decision.kind !== "planned") throw new Error("expected plan");
    await first.commitContextMaintenance({
      attemptId: decision.attempt.id,
      summary: "persisted summary",
      generatorIdentity: "test-generator-v1",
    });
    const reopened = new ContextEngine({
      store: await JsonContextStore.open(file),
    });
    expect(
      await reopened.getContextMaintenanceAttempt(decision.attempt.id),
    ).toEqual(decision.attempt);
    expect(
      await reopened.getContextMaintenanceCompletion(decision.attempt.id),
    ).toMatchObject({
      status: "completed",
      generatorIdentity: "test-generator-v1",
    });
  });

  it("hard-gates the exact input before Provider call or started ModelCall", async () => {
    const { engine, provider } = maintenanceFixture();
    const root = await startedRoot(engine);
    const revision = await engine.getContextRevision(
      (await engine.getBranch(root.branchId)).contextRevisionId,
    );
    const blocks = await Promise.all(
      revision.blockIds.map((blockId) => engine.getBlock(blockId)),
    );
    const measurement = await new Utf8ContextSizer().measure({
      revisionId: revision.id,
      messages: await engine.getMaterializedContext(revision.id),
      blocks,
    });
    const max = measurement.totalUnits;
    await expect(
      engine.prepareModelCall(root.branchId, {
        capacityPolicy: {
          ...BASE_POLICY,
          maxInputUnits: max,
          maintenanceThresholdUnits: max - 1,
          targetAfterCompactionUnits: max - 2,
          reservedOutputUnits: 1,
          reservedInterventionUnits: 0,
        },
      }),
    ).rejects.toBeInstanceOf(ContextCapacityExceededError);
    expect(provider.calls).toHaveLength(0);
    expect((await engine.getRunGraph(root.runId)).modelCalls).toHaveLength(0);
    expect((await engine.getBranch(root.branchId)).state.kind).toBe(
      "ready-for-model",
    );
  });

  it("conflicts when begin requestId is reused with a different Policy", async () => {
    const { engine } = maintenanceFixture();
    const root = await startedRoot(engine);
    await engine.beginContextMaintenance({
      branchId: root.branchId,
      policy: forcePolicy,
      requestId: "conflicting-begin",
    });
    await expect(
      engine.beginContextMaintenance({
        branchId: root.branchId,
        policy: { ...forcePolicy, minimumCandidateUnits: 2 },
        requestId: "conflicting-begin",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
  });
});
