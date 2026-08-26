import { describe, expect, it } from "vitest";
import {
  AgentRuntime,
  ContextEngine,
  InMemoryContextStore,
  ModelCompactionSummaryGenerator,
  MonotonicIdGenerator,
  ScriptedCompactionSummaryGenerator,
  ScriptedModelProvider,
  ToolRegistry,
  type ContextCapacityPolicy,
  type ContextMeasurement,
  type ContextSizer,
} from "../src/index.js";
import { startedRoot, TestClock } from "./helpers.js";

class BlockWeightSizer implements ContextSizer {
  public readonly id = "block-weight-test";

  public constructor(private readonly summaryUnits = 1) {}

  public async measure(
    input: Parameters<ContextSizer["measure"]>[0],
  ): Promise<ContextMeasurement> {
    const blockUnits = input.blocks.map((block) => ({
      blockId: block.id,
      units:
        block.kind === "system-instruction" ||
        block.kind === "developer-instruction" ||
        block.kind === "historical-summary"
          ? this.summaryUnits
          : block.kind === "reminder"
            ? 100
            : 100,
    }));
    return {
      sizerId: this.id,
      totalUnits: blockUnits.reduce((sum, item) => sum + item.units, 0),
      blockUnits,
    };
  }
}

class ReminderSensitiveSizer implements ContextSizer {
  public readonly id = "reminder-sensitive-test";

  public async measure(
    input: Parameters<ContextSizer["measure"]>[0],
  ): Promise<ContextMeasurement> {
    const blockUnits = input.blocks.map((block) => ({
      blockId: block.id,
      units:
        block.kind === "reminder"
          ? 100
          : block.kind === "historical-summary"
            ? 1
            : block.kind === "system-instruction"
              ? 1
              : 20,
    }));
    return {
      sizerId: this.id,
      totalUnits: blockUnits.reduce((sum, item) => sum + item.units, 0),
      blockUnits,
    };
  }
}

const POLICY: ContextCapacityPolicy = {
  maxInputUnits: 250,
  maintenanceThresholdUnits: 50,
  targetAfterCompactionUnits: 10,
  reservedOutputUnits: 0,
  reservedInterventionUnits: 0,
  minRecentUserMessages: 0,
  minimumCandidateUnits: 1,
  maxCompactionPassesPerRunBranchInvocation: 2,
};

function fixture(
  sizer: ContextSizer = new BlockWeightSizer(),
  outputs = [{ content: "main provider final" }],
) {
  const store = new InMemoryContextStore();
  const provider = new ScriptedModelProvider(outputs);
  const engine = new ContextEngine({
    store,
    provider,
    contextSizer: sizer,
    idGenerator: new MonotonicIdGenerator(),
    clock: new TestClock(),
  });
  return { store, provider, engine };
}

describe("AgentRuntime automatic Context Maintenance", () => {
  it("generates, compacts, remeasures, then calls the main Provider", async () => {
    const data = fixture();
    const root = await startedRoot(data.engine);
    const generator = new ScriptedCompactionSummaryGenerator([
      "User asked for file analysis; preserve the stable constraints.",
    ]);
    const events: string[] = [];
    const runtime = new AgentRuntime({
      contextEngine: data.engine,
      tools: new ToolRegistry(),
      contextMaintenance: { policy: POLICY, summaryGenerator: generator },
      eventSink: { emit: (event) => void events.push(event.kind) },
    });

    const result = await runtime.runBranch({ branchId: root.branchId });
    expect(result).toMatchObject({
      status: "completed",
      modelCalls: 1,
      maintenanceCalls: 1,
    });
    expect(generator.calls).toHaveLength(1);
    expect(data.provider.calls).toHaveLength(1);
    expect(data.provider.calls[0]?.continuation).toBeNull();
    expect(events).toContain("context-maintenance-planned");
    expect(events).toContain("context-maintenance-completed");
    const snapshot = await data.store.exportSnapshot();
    expect(snapshot.contextMaintenanceAttempts).toHaveLength(2);
    expect(snapshot.contextMaintenanceCompletions).toHaveLength(2);
  });

  it("records generator failure and keeps the Branch resumable without main Provider call", async () => {
    const data = fixture();
    const root = await startedRoot(data.engine);
    const before = await data.engine.getBranch(root.branchId);
    const generator = new ScriptedCompactionSummaryGenerator([
      new Error("summary provider offline"),
    ]);
    const result = await new AgentRuntime({
      contextEngine: data.engine,
      tools: new ToolRegistry(),
      contextMaintenance: { policy: POLICY, summaryGenerator: generator },
    }).runBranch({ branchId: root.branchId });

    expect(result).toMatchObject({ status: "interrupted", resumable: true });
    expect(data.provider.calls).toHaveLength(0);
    expect(await data.engine.getBranch(root.branchId)).toEqual(before);
    expect(
      (await data.store.exportSnapshot()).contextMaintenanceCompletions,
    ).toEqual([expect.objectContaining({ status: "failed" })]);
  });

  it("returns blocked without invoking either Provider when no legal range exists", async () => {
    const data = fixture();
    const root = await startedRoot(data.engine);
    const generator = new ScriptedCompactionSummaryGenerator(["unused"]);
    const result = await new AgentRuntime({
      contextEngine: data.engine,
      tools: new ToolRegistry(),
      contextMaintenance: {
        policy: { ...POLICY, minRecentUserMessages: 1 },
        summaryGenerator: generator,
      },
    }).runBranch({ branchId: root.branchId });

    expect(result).toMatchObject({
      status: "context-capacity-blocked",
      reason: "protected-block-barrier",
      resumable: true,
    });
    expect(generator.calls).toHaveLength(0);
    expect(data.provider.calls).toHaveLength(0);
  });

  it("enforces max Compaction passes when summaries remain above threshold", async () => {
    const data = fixture(new BlockWeightSizer(100));
    const root = await startedRoot(data.engine);
    const generator = new ScriptedCompactionSummaryGenerator([
      "still considered large by the test sizer",
    ]);
    const result = await new AgentRuntime({
      contextEngine: data.engine,
      tools: new ToolRegistry(),
      contextMaintenance: {
        policy: {
          ...POLICY,
          maxCompactionPassesPerRunBranchInvocation: 1,
        },
        summaryGenerator: generator,
      },
    }).runBranch({ branchId: root.branchId });

    expect(result).toMatchObject({
      status: "context-capacity-blocked",
      reason: "max-compaction-passes",
    });
    expect(generator.calls).toHaveLength(1);
    expect(data.provider.calls).toHaveLength(0);
  });

  it("enforces the invocation-local maintenance-call budget", async () => {
    const data = fixture();
    const root = await startedRoot(data.engine);
    const generator = new ScriptedCompactionSummaryGenerator(["unused"]);
    const result = await new AgentRuntime({
      contextEngine: data.engine,
      tools: new ToolRegistry(),
      contextMaintenance: { policy: POLICY, summaryGenerator: generator },
    }).runBranch({
      branchId: root.branchId,
      budget: { maxMaintenanceCalls: 0 },
    });
    expect(result).toMatchObject({
      status: "budget-exhausted",
      limit: "maintenance-calls",
    });
    expect(generator.calls).toHaveLength(0);
    expect(data.provider.calls).toHaveLength(0);
  });

  it("remeasures after a due Reminder makes the true prepared input exceed hard limit", async () => {
    const data = fixture(new ReminderSensitiveSizer());
    const root = await startedRoot(data.engine);
    await data.engine.scheduleReminder({
      runId: root.runId,
      content: "large protected reminder",
      authority: "developer",
      trigger: { kind: "before-next-model-call" },
      placement: { kind: "tail" },
      lifetime: { kind: "sticky" },
    });
    const generator = new ScriptedCompactionSummaryGenerator(["small summary"]);
    const result = await new AgentRuntime({
      contextEngine: data.engine,
      tools: new ToolRegistry(),
      contextMaintenance: {
        policy: {
          ...POLICY,
          maxInputUnits: 80,
          maintenanceThresholdUnits: 50,
          minimumCandidateUnits: 5,
        },
        summaryGenerator: generator,
      },
    }).runBranch({ branchId: root.branchId });

    expect(result).toMatchObject({ status: "context-capacity-blocked" });
    expect(generator.calls).toHaveLength(1);
    expect(data.provider.calls).toHaveLength(0);
    expect((await data.engine.getRunGraph(root.runId)).modelCalls).toHaveLength(
      0,
    );
  });

  it("rejects Tool Calls from a dedicated model summary provider and never carries continuation", async () => {
    const data = fixture();
    const root = await startedRoot(data.engine);
    const decision = await data.engine.beginContextMaintenance({
      branchId: root.branchId,
      policy: POLICY,
      requestId: "model-generator-attempt",
    });
    if (decision.kind !== "planned") throw new Error("expected plan");
    const maintenanceProvider = new ScriptedModelProvider([
      {
        content: "not accepted with tool calls",
        toolCalls: [
          {
            id: "bad-summary-tool",
            name: "lookup",
            arguments: {},
            toolRevision: "1",
          },
        ],
      },
    ]);
    const generator = new ModelCompactionSummaryGenerator({
      provider: maintenanceProvider,
      promptRevision: "compaction-v1",
    });
    await expect(
      generator.generate({
        attemptId: decision.attempt.id,
        source: decision.source,
        targetUnits: 10,
      }),
    ).rejects.toBeInstanceOf(Error);
    expect(maintenanceProvider.calls[0]?.continuation).toBeNull();
  });
});
