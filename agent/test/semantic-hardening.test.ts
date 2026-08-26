import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentRuntime,
  CLOSE_EXPLORATION_TOOL_NAME,
  ContextEngine,
  ContextInvariantError,
  ExplorationSquashEffectsUnverifiedError,
  GenericContextRenderer,
  InMemoryContextStore,
  JsonContextStore,
  ModelCompactionSummaryGenerator,
  MonotonicIdGenerator,
  OPEN_EXPLORATION_TOOL_NAME,
  ScriptedCompactionSummaryGenerator,
  ScriptedModelProvider,
  StoreConflictError,
  ToolRegistry,
  assertCompactionSourceAlignment,
  type CompactionSummaryGenerator,
  type ContextCapacityPolicy,
  type ContextMeasurement,
  type ContextSizer,
  type ModelOutput,
  type ToolObservation,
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

const FORCE_POLICY: ContextCapacityPolicy = {
  maxInputUnits: 10_000,
  maintenanceThresholdUnits: 50,
  targetAfterCompactionUnits: 10,
  reservedOutputUnits: 0,
  reservedInterventionUnits: 0,
  minRecentUserMessages: 0,
  minimumCandidateUnits: 1,
  maxCompactionPassesPerRunBranchInvocation: 2,
};

class CompactableWeightSizer implements ContextSizer {
  public readonly id: string = "compactable-weight-v1";

  public constructor(private readonly summaryUnits = 1) {}

  public async measure(
    input: Parameters<ContextSizer["measure"]>[0],
  ): Promise<ContextMeasurement> {
    const blockUnits = input.blocks.map((block) => ({
      blockId: block.id,
      units:
        block.kind === "system-instruction" ||
        block.kind === "developer-instruction"
          ? 1
          : block.kind === "historical-summary"
            ? this.summaryUnits
            : 100,
    }));
    return {
      sizerId: this.id,
      totalUnits: blockUnits.reduce((sum, item) => sum + item.units, 0),
      blockUnits,
    };
  }
}

class AbortAfterMeasureSizer extends CompactableWeightSizer {
  public override readonly id = "abort-after-measure-v1";

  public constructor(private readonly controller: AbortController) {
    super();
  }

  public override async measure(
    input: Parameters<ContextSizer["measure"]>[0],
  ): Promise<ContextMeasurement> {
    const measurement = await super.measure(input);
    this.controller.abort("abort after planning measurement");
    return { ...measurement, sizerId: this.id };
  }
}

class AbortDuringGeneration implements CompactionSummaryGenerator {
  public readonly identity = "abort-during-generation-v1";
  public calls = 0;

  public constructor(private readonly controller: AbortController) {}

  public async generate(): Promise<{ readonly content: string }> {
    this.calls += 1;
    this.controller.abort("abort after generator invocation");
    const error = new Error("generation aborted");
    error.name = "AbortError";
    throw error;
  }
}

function openOutput(): ModelOutput {
  return {
    toolCalls: [
      {
        id: "open-control",
        name: OPEN_EXPLORATION_TOOL_NAME,
        arguments: { goal: "inspect a disposable path" },
        toolRevision: "1",
      },
    ],
  };
}

function closeSquashOutput(): ModelOutput {
  return {
    toolCalls: [
      {
        id: "close-control",
        name: CLOSE_EXPLORATION_TOOL_NAME,
        arguments: {
          disposition: "squash",
          retainedSummary: "The exploration produced a safe retained fact.",
          externalEffectsAssertion: "none-or-read-only",
        },
        toolRevision: "1",
      },
    ],
  };
}

function closeKeepOutput(callId = "close-keep-control"): ModelOutput {
  return {
    toolCalls: [
      {
        id: callId,
        name: CLOSE_EXPLORATION_TOOL_NAME,
        arguments: { disposition: "keep" },
        toolRevision: "1",
      },
    ],
  };
}

function runtimeFixture(
  outputs: readonly ModelOutput[],
  options: {
    readonly store?: InMemoryContextStore;
    readonly sizer?: ContextSizer;
  } = {},
) {
  const store = options.store ?? new InMemoryContextStore();
  const provider = new ScriptedModelProvider(outputs);
  const engine = new ContextEngine({
    store,
    provider,
    ...(options.sizer === undefined ? {} : { contextSizer: options.sizer }),
    idGenerator: new MonotonicIdGenerator(),
    clock: new TestClock(),
  });
  return { engine, provider, store };
}

async function openManualScope(engine: ContextEngine) {
  const root = await startedRoot(engine);
  const checkpoint = await engine.createPrefixCheckpoint({
    branchId: root.branchId,
  });
  const scope = await engine.openExplorationScope({
    branchId: root.branchId,
    checkpointId: checkpoint.id,
    goal: "audit exact Tool effects",
    requestId: `open:${root.branchId}`,
  });
  return { root, checkpoint, scope };
}

async function appendAuditedToolCall(input: {
  readonly engine: ContextEngine;
  readonly branchId: string;
  readonly callId: string;
  readonly toolRevision?: string;
  readonly provenance: ToolObservation["provenance"];
}) {
  const toolRevision = input.toolRevision ?? "1";
  const prepared = await input.engine.prepareModelCall(input.branchId);
  await input.engine.commitModelOutput({
    modelCallId: prepared.modelCall.id,
    output: {
      toolCalls: [
        {
          id: input.callId,
          name: "write-service",
          arguments: { value: input.callId },
          toolRevision,
        },
      ],
    },
  });
  const observation = await input.engine.recordToolObservation({
    toolName: "write-service",
    arguments: { value: input.callId },
    toolRevision,
    content: { recorded: input.callId },
    resultKind: "success",
    provenance: input.provenance,
  });
  await input.engine.commitToolObservation({
    branchId: input.branchId,
    callId: input.callId,
    observationId: observation.id,
  });
  return observation;
}

async function appendSemanticToolHistory(
  engine: ContextEngine,
  branchId: string,
) {
  const prepared = await engine.prepareModelCall(branchId);
  await engine.commitModelOutput({
    modelCallId: prepared.modelCall.id,
    output: {
      content: "Assistant requested three evidence tools.",
      toolCalls: [
        {
          id: "semantic-success",
          name: "lookup",
          arguments: { slot: "success" },
          toolRevision: "1",
        },
        {
          id: "semantic-error",
          name: "lookup",
          arguments: { slot: "error" },
          toolRevision: "1",
        },
        {
          id: "semantic-cancelled",
          name: "lookup",
          arguments: { slot: "cancelled" },
          toolRevision: "1",
        },
      ],
    },
  });
  const outcomes = [
    {
      callId: "semantic-success",
      content: { fact: "UNIQUE_TOOL_FACT_7F3A" },
      resultKind: "success" as const,
    },
    {
      callId: "semantic-error",
      content: {
        name: "StructuredToolError",
        code: "LOOKUP_DENIED",
        message: "structured failure content",
      },
      resultKind: "error" as const,
    },
    {
      callId: "semantic-cancelled",
      content: { cancelled: true, reason: "operator cancelled lookup" },
      resultKind: "cancelled" as const,
    },
  ];
  for (const outcome of outcomes) {
    const observation = await engine.recordToolObservation({
      toolName: "lookup",
      arguments: { slot: outcome.callId.replace("semantic-", "") },
      toolRevision: "1",
      content: outcome.content,
      resultKind: outcome.resultKind,
      provenance: { kind: "synthetic", reason: "semantic projection fixture" },
    });
    await engine.commitToolObservation({
      branchId,
      callId: outcome.callId,
      observationId: observation.id,
    });
  }
}

describe("cross-module semantic hardening", () => {
  it("exploration never executes a non-read-only tool before a squashable close", async () => {
    const data = runtimeFixture([
      openOutput(),
      {
        toolCalls: [
          {
            id: "blocked-write",
            name: "write-service",
            arguments: { value: 7 },
            toolRevision: "1",
          },
        ],
      },
      closeSquashOutput(),
      { content: "Final answer after the safely squashed exploration." },
    ]);
    const externalWrites: number[] = [];
    const tools = new ToolRegistry();
    tools.register({
      name: "write-service",
      revision: "1",
      retryMode: "idempotent",
      async execute(input) {
        externalWrites.push((input.arguments as { value: number }).value);
        return { kind: "success", content: { written: true } };
      },
    });
    const root = await startedRoot(data.engine);
    const result = await new AgentRuntime({
      contextEngine: data.engine,
      tools,
      contextControl: { exploration: "enabled" },
    }).runBranch({ branchId: root.branchId });

    expect(result.status).toBe("completed");
    expect(externalWrites).toEqual([]);
    const snapshot = await data.store.exportSnapshot();
    const blocked = snapshot.observations.find(
      (observation) => observation.provenance.kind === "policy-blocked",
    );
    expect(blocked).toMatchObject({
      resultKind: "error",
      content: {
        name: "ExplorationToolPolicyError",
        code: "EXPLORATION_TOOL_NOT_READ_ONLY",
      },
      provenance: {
        kind: "policy-blocked",
        toolName: "write-service",
        toolRevision: "1",
        effectClassification: "idempotent",
      },
    });
    expect(snapshot.explorationClosures).toEqual([
      expect.objectContaining({ disposition: "squash" }),
    ]);
  });

  it("allows an exact read-only Tool once and then squashes its Exploration", async () => {
    const data = runtimeFixture([
      openOutput(),
      {
        toolCalls: [
          {
            id: "read-once",
            name: "read-service",
            arguments: { key: "fact" },
            toolRevision: "7",
          },
        ],
      },
      closeSquashOutput(),
      { content: "Final answer." },
    ]);
    let handlerCalls = 0;
    const tools = new ToolRegistry();
    tools.register({
      name: "read-service",
      revision: "7",
      retryMode: "read-only",
      async execute() {
        handlerCalls += 1;
        return { kind: "success", content: { fact: "read safely" } };
      },
    });
    const root = await startedRoot(data.engine);
    expect(
      await new AgentRuntime({
        contextEngine: data.engine,
        tools,
        contextControl: { exploration: "enabled" },
      }).runBranch({ branchId: root.branchId }),
    ).toMatchObject({ status: "completed" });
    expect(handlerCalls).toBe(1);
    expect(
      (await data.store.exportSnapshot()).observations.find(
        (observation) => observation.provenance.kind === "executed",
      ),
    ).toMatchObject({
      provenance: {
        kind: "executed",
        toolName: "read-service",
        toolRevision: "7",
        effectClassification: "read-only",
      },
    });
  });

  it("does not trust a none-or-read-only assertion over persisted write evidence", async () => {
    const data = runtimeFixture([]);
    const opened = await openManualScope(data.engine);
    await appendAuditedToolCall({
      engine: data.engine,
      branchId: opened.root.branchId,
      callId: "legacy-write",
      provenance: {
        kind: "executed",
        toolName: "write-service",
        toolRevision: "1",
        executionId: "legacy-execution",
        effectClassification: "idempotent",
      },
    });

    await expect(
      data.engine.closeExplorationScope({
        scopeId: opened.scope.id,
        sourceBranchId: opened.root.branchId,
        disposition: "squash",
        retainedSummary: "Caller claims it was safe.",
        externalEffectsAssertion: "none-or-read-only",
        requestId: "unsafe-squash",
      }),
    ).rejects.toBeInstanceOf(ExplorationSquashEffectsUnverifiedError);
    expect(
      await data.engine.getActiveExplorationScope(opened.root.branchId),
    ).toEqual(opened.scope);
    await expect(
      data.engine.closeExplorationScope({
        scopeId: opened.scope.id,
        sourceBranchId: opened.root.branchId,
        disposition: "keep",
        requestId: "keep-unsafe-trace",
      }),
    ).resolves.toMatchObject({ disposition: "keep" });
  });

  it.each([
    [
      "mismatched exact revision",
      {
        kind: "executed",
        toolName: "write-service",
        toolRevision: "2",
        executionId: "mismatched-revision",
        effectClassification: "read-only",
      } satisfies ToolObservation["provenance"],
    ],
    [
      "legacy missing classification",
      {
        kind: "executed",
        toolName: "write-service",
        toolRevision: "1",
        executionId: "legacy-unclassified",
      } satisfies ToolObservation["provenance"],
    ],
  ])("fails closed for %s", async (_label, provenance) => {
    const data = runtimeFixture([]);
    const opened = await openManualScope(data.engine);
    await appendAuditedToolCall({
      engine: data.engine,
      branchId: opened.root.branchId,
      callId: "unknown-effect",
      provenance,
    });
    await expect(
      data.engine.closeExplorationScope({
        scopeId: opened.scope.id,
        sourceBranchId: opened.root.branchId,
        disposition: "squash",
        retainedSummary: "must not be accepted",
        externalEffectsAssertion: "none-or-read-only",
        requestId: `reject:${_label}`,
      }),
    ).rejects.toBeInstanceOf(ExplorationSquashEffectsUnverifiedError);
  });

  it("rejects squash for an unavailable exact revision and still permits keep", async () => {
    const data = runtimeFixture([
      openOutput(),
      {
        toolCalls: [
          {
            id: "unknown-revision",
            name: "read-service",
            arguments: {},
            toolRevision: "1",
          },
        ],
      },
      closeSquashOutput(),
      closeKeepOutput(),
      { content: "final after conservative keep" },
    ]);
    let handlerCalls = 0;
    const tools = new ToolRegistry();
    tools.register({
      name: "read-service",
      revision: "2",
      retryMode: "read-only",
      async execute() {
        handlerCalls += 1;
        return { kind: "success", content: "wrong revision" };
      },
    });
    const root = await startedRoot(data.engine);
    await expect(
      new AgentRuntime({
        contextEngine: data.engine,
        tools,
        contextControl: { exploration: "enabled" },
      }).runBranch({ branchId: root.branchId }),
    ).resolves.toMatchObject({ status: "completed" });
    expect(handlerCalls).toBe(0);
    const snapshot = await data.store.exportSnapshot();
    expect(JSON.stringify(snapshot.observations)).toContain("TOOL_UNAVAILABLE");
    expect(JSON.stringify(snapshot.observations)).toContain(
      "EXPLORATION_SQUASH_EFFECTS_UNVERIFIED",
    );
    expect(snapshot.explorationClosures).toEqual([
      expect.objectContaining({ disposition: "keep" }),
    ]);
  });

  it("treats recovered tool-running writes as indeterminate and permits abandon", async () => {
    const data = runtimeFixture([]);
    const opened = await openManualScope(data.engine);
    const prepared = await data.engine.prepareModelCall(opened.root.branchId);
    await data.engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: {
        toolCalls: [
          {
            id: "indeterminate-running-write",
            name: "write-service",
            arguments: {},
            toolRevision: "1",
          },
        ],
      },
    });
    await data.engine.startTool(
      opened.root.branchId,
      "indeterminate-running-write",
    );
    let handlerCalls = 0;
    const tools = new ToolRegistry();
    tools.register({
      name: "write-service",
      revision: "1",
      retryMode: "idempotent",
      async execute() {
        handlerCalls += 1;
        return { kind: "success", content: "must not run during recovery" };
      },
    });
    await expect(
      new AgentRuntime({ contextEngine: data.engine, tools }).runBranch({
        branchId: opened.root.branchId,
        budget: { maxModelCalls: 0 },
      }),
    ).resolves.toMatchObject({ status: "budget-exhausted" });
    expect(handlerCalls).toBe(0);
    const recoveredProvenance = (await data.store.exportSnapshot())
      .observations[0]?.provenance;
    expect(recoveredProvenance?.kind).toBe("synthetic");
    if (recoveredProvenance?.kind !== "synthetic")
      throw new Error("expected synthetic recovery provenance");
    expect(recoveredProvenance.reason).toContain("indeterminate tool-running");
    await expect(
      data.engine.closeExplorationScope({
        scopeId: opened.scope.id,
        sourceBranchId: opened.root.branchId,
        disposition: "squash",
        retainedSummary: "cannot prove the old process did not write",
        externalEffectsAssertion: "none-or-read-only",
        requestId: "reject-running-recovery",
      }),
    ).rejects.toBeInstanceOf(ExplorationSquashEffectsUnverifiedError);
    await expect(
      data.engine.closeExplorationScope({
        scopeId: opened.scope.id,
        sourceBranchId: opened.root.branchId,
        disposition: "abandon",
        requestId: "abandon-running-recovery",
      }),
    ).resolves.toMatchObject({ disposition: "abandon" });
  });

  it("preserves policy-block proof and fail-closed evidence across JSON reopen", async () => {
    const directory = await mkdtemp(join(tmpdir(), "effects-roundtrip-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const firstStore = await JsonContextStore.open(file);
    const first = new ContextEngine({
      store: firstStore,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const safe = await openManualScope(first);
    await appendAuditedToolCall({
      engine: first,
      branchId: safe.root.branchId,
      callId: "blocked-before-handler",
      provenance: {
        kind: "policy-blocked",
        toolName: "write-service",
        toolRevision: "1",
        effectClassification: "idempotent",
        policyCode: "EXPLORATION_TOOL_NOT_READ_ONLY",
      },
    });
    const unsafe = await openManualScope(first);
    await appendAuditedToolCall({
      engine: first,
      branchId: unsafe.root.branchId,
      callId: "executed-write",
      provenance: {
        kind: "executed",
        toolName: "write-service",
        toolRevision: "1",
        executionId: "persisted-write",
        effectClassification: "idempotent",
      },
    });

    const reopened = new ContextEngine({
      store: await JsonContextStore.open(file),
    });
    await expect(
      reopened.closeExplorationScope({
        scopeId: safe.scope.id,
        sourceBranchId: safe.root.branchId,
        disposition: "squash",
        retainedSummary: "blocked handler had no external effect",
        externalEffectsAssertion: "none-or-read-only",
        requestId: "safe-after-reopen",
      }),
    ).resolves.toMatchObject({ disposition: "squash" });
    await expect(
      reopened.closeExplorationScope({
        scopeId: unsafe.scope.id,
        sourceBranchId: unsafe.root.branchId,
        disposition: "squash",
        retainedSummary: "executed write remains unsafe",
        externalEffectsAssertion: "none-or-read-only",
        requestId: "unsafe-after-reopen",
      }),
    ).rejects.toBeInstanceOf(ExplorationSquashEffectsUnverifiedError);
  });

  it("maintenance provider receives resolved tool observation content", async () => {
    const data = runtimeFixture([], { sizer: new CompactableWeightSizer() });
    const root = await startedRoot(data.engine);
    await appendSemanticToolHistory(data.engine, root.branchId);
    const decision = await data.engine.beginContextMaintenance({
      branchId: root.branchId,
      policy: FORCE_POLICY,
      requestId: "semantic-projection",
    });
    if (decision.kind !== "planned") throw new Error("expected plan");

    expect(
      decision.source.messages.map((message) =>
        "toolCall" in message
          ? `call:${message.toolCall.id}`
          : message.role === "tool"
            ? `result:${message.callId}:${message.resultKind}`
            : message.role,
      ),
    ).toEqual([
      "user",
      "assistant",
      "call:semantic-success",
      "call:semantic-error",
      "call:semantic-cancelled",
      "result:semantic-success:success",
      "result:semantic-error:error",
      "result:semantic-cancelled:cancelled",
    ]);
    expect(
      decision.source.messages.flatMap((message) => message.sourceBlockIds),
    ).toEqual(decision.source.sourceBlockIds);
    const maintenanceProvider = new ScriptedModelProvider([
      { content: "resolved semantic summary" },
    ]);
    await new ModelCompactionSummaryGenerator({
      provider: maintenanceProvider,
      promptRevision: "resolved-source-v1",
    }).generate({
      attemptId: decision.attempt.id,
      source: decision.source,
      targetUnits: decision.targetUnits,
    });
    const wire = JSON.stringify(maintenanceProvider.calls[0]);
    expect(wire).toContain("UNIQUE_TOOL_FACT_7F3A");
    expect(wire).toContain("LOOKUP_DENIED");
    expect(wire).toContain("operator cancelled lookup");
  });

  it("rejects partial ranges and message/sourceBlockIds disagreement", async () => {
    const data = runtimeFixture([], { sizer: new CompactableWeightSizer() });
    const root = await startedRoot(data.engine);
    await appendSemanticToolHistory(data.engine, root.branchId);
    const decision = await data.engine.beginContextMaintenance({
      branchId: root.branchId,
      policy: FORCE_POLICY,
      requestId: "projection-alignment",
    });
    if (decision.kind !== "planned") throw new Error("expected plan");
    expect(() =>
      assertCompactionSourceAlignment({
        sourceBlockIds: decision.source.sourceBlockIds,
        messages: decision.source.messages.slice(1),
      }),
    ).toThrow(ContextInvariantError);

    const resultMessage = decision.source.messages.find(
      (message) => message.role === "tool",
    );
    if (resultMessage === undefined) throw new Error("missing result message");
    const branch = await data.engine.getBranch(root.branchId);
    await expect(
      new GenericContextRenderer(data.store).projectRange(
        branch.contextRevisionId,
        resultMessage.sourceBlockIds,
      ),
    ).rejects.toBeInstanceOf(Error);
  });

  it("reconstructs identical semantic source after JSON reopen without duplicating observations", async () => {
    const directory = await mkdtemp(join(tmpdir(), "projection-roundtrip-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const store = await JsonContextStore.open(file);
    const first = new ContextEngine({
      store,
      contextSizer: new CompactableWeightSizer(),
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(first);
    await appendSemanticToolHistory(first, root.branchId);
    const original = await first.beginContextMaintenance({
      branchId: root.branchId,
      policy: FORCE_POLICY,
      requestId: "persisted-projection",
    });
    if (original.kind !== "planned") throw new Error("expected plan");
    expect(JSON.stringify(original.attempt)).not.toContain(
      "UNIQUE_TOOL_FACT_7F3A",
    );
    const observationCount = (await store.exportSnapshot()).observations.length;

    const reopened = new ContextEngine({
      store: await JsonContextStore.open(file),
    });
    const reconstructed = await reopened.beginContextMaintenance({
      branchId: root.branchId,
      policy: FORCE_POLICY,
      requestId: "persisted-projection",
    });
    if (reconstructed.kind !== "planned") throw new Error("expected plan");
    expect(reconstructed.source).toEqual(original.source);
    expect(
      (await (await JsonContextStore.open(file)).exportSnapshot()).observations,
    ).toHaveLength(observationCount);
  });

  it("projects historical and exploration summaries as low-authority user history", async () => {
    const data = runtimeFixture([]);
    const historicalRoot = await startedRoot(data.engine);
    const historicalRevision = await data.engine.getContextRevision(
      (await data.engine.getBranch(historicalRoot.branchId)).contextRevisionId,
    );
    const userBlockId = historicalRevision.blockIds.at(-1);
    if (userBlockId === undefined) throw new Error("missing user block");
    const compacted = await data.engine.compactBranch({
      branchId: historicalRoot.branchId,
      range: { fromBlockId: userBlockId, throughBlockId: userBlockId },
      summary: { content: "historical retained fact" },
    });
    const historicalBlockId = compacted.compactionRevision.blockIds.at(-1);
    if (historicalBlockId === undefined)
      throw new Error("missing history summary");
    const historical = await new GenericContextRenderer(
      data.store,
    ).projectRange(compacted.compactionRevision.id, [historicalBlockId]);
    const historicalMessage = historical.messages[0];
    expect(historicalMessage?.role).toBe("user");
    if (historicalMessage === undefined || !("content" in historicalMessage))
      throw new Error("expected historical content message");
    expect(historicalMessage.content).toContain("historical retained fact");

    const explored = await openManualScope(data.engine);
    const prepared = await data.engine.prepareModelCall(explored.root.branchId);
    await data.engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: { content: "discarded exploration detail" },
    });
    const closure = await data.engine.closeExplorationScope({
      scopeId: explored.scope.id,
      sourceBranchId: explored.root.branchId,
      disposition: "squash",
      retainedSummary: "exploration retained fact",
      externalEffectsAssertion: "none-or-read-only",
      requestId: "summary-projection-close",
    });
    const explorationRevision = await data.engine.getContextRevision(
      closure.resultRevisionId,
    );
    const explorationBlockId = explorationRevision.blockIds.at(-1);
    if (explorationBlockId === undefined)
      throw new Error("missing exploration summary");
    const exploration = await new GenericContextRenderer(
      data.store,
    ).projectRange(explorationRevision.id, [explorationBlockId]);
    const explorationMessage = exploration.messages[0];
    expect(explorationMessage?.role).toBe("user");
    if (explorationMessage === undefined || !("content" in explorationMessage))
      throw new Error("expected exploration content message");
    expect(explorationMessage.content).toContain("exploration retained fact");
  });

  it.each([
    [false, false, undefined],
    [false, true, ["ordinary.lookup"]],
    [true, false, [CLOSE_EXPLORATION_TOOL_NAME, OPEN_EXPLORATION_TOOL_NAME]],
    [
      true,
      true,
      [
        CLOSE_EXPLORATION_TOOL_NAME,
        OPEN_EXPLORATION_TOOL_NAME,
        "ordinary.lookup",
      ],
    ],
  ])(
    "sends Provider tools independently (control=%s ordinary=%s)",
    async (controlEnabled, ordinaryEnabled, expectedNames) => {
      const data = runtimeFixture([{ content: "final" }]);
      const tools = new ToolRegistry();
      if (ordinaryEnabled) {
        tools.register({
          name: "ordinary.lookup",
          revision: "1",
          retryMode: "read-only",
          async execute() {
            return { kind: "success", content: null };
          },
        });
      }
      const root = await startedRoot(data.engine);
      await new AgentRuntime({
        contextEngine: data.engine,
        tools,
        ...(controlEnabled
          ? { contextControl: { exploration: "enabled" as const } }
          : {}),
      }).runBranch({ branchId: root.branchId });
      const definitions = data.provider.calls[0]?.tools;
      if (expectedNames === undefined) {
        expect(definitions).toBeUndefined();
      } else {
        const names = definitions?.map((definition) => definition.name);
        expect(names).toEqual(expectedNames);
        expect(new Set(names).size).toBe(expectedNames.length);
      }
    },
  );

  it("final model output conservatively keeps an unclosed exploration scope", async () => {
    const data = runtimeFixture([
      openOutput(),
      { content: "Final content produced while the Scope was still active." },
    ]);
    const root = await startedRoot(data.engine);
    await data.engine.selectExecutionBranch({
      runId: root.runId,
      branchId: root.branchId,
    });
    const runtime = new AgentRuntime({
      contextEngine: data.engine,
      tools: new ToolRegistry(),
      contextControl: { exploration: "enabled" },
    });
    const result = await runtime.runBranch({ branchId: root.branchId });
    expect(result).toMatchObject({ status: "completed" });
    if (result.status !== "completed") throw new Error("expected completion");
    expect(
      await data.engine.getActiveExplorationScope(root.branchId),
    ).toBeNull();
    const snapshot = await data.store.exportSnapshot();
    expect(snapshot.explorationClosures).toEqual([
      expect.objectContaining({
        disposition: "keep",
        resultBranchId: root.branchId,
        closedBy: {
          kind: "runtime-policy",
          reason: "final-output-with-active-scope",
        },
      }),
    ]);
    expect(
      await data.engine.getMaterializedContext(result.finalContextRevisionId),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          content: "Final content produced while the Scope was still active.",
        }),
      ]),
    );
    expect((await data.engine.getRunGraph(root.runId)).run.status).toBe(
      "completed",
    );
    expect(await runtime.runBranch({ branchId: root.branchId })).toMatchObject({
      status: "already-terminal",
    });
    expect(
      (await data.store.exportSnapshot()).explorationClosures,
    ).toHaveLength(1);
  });

  it("rejects direct Branch completion while an Exploration Scope is active", async () => {
    const data = runtimeFixture([]);
    const opened = await openManualScope(data.engine);
    await expect(
      data.engine.completeBranch(opened.root.branchId),
    ).rejects.toBeInstanceOf(StoreConflictError);
    expect(
      (await data.engine.getBranch(opened.root.branchId)).state.kind,
    ).not.toBe("completed");
  });

  it("round-trips the automatic keep actor and reason", async () => {
    const directory = await mkdtemp(join(tmpdir(), "runtime-keep-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const store = await JsonContextStore.open(file);
    const provider = new ScriptedModelProvider([
      openOutput(),
      { content: "final with automatic keep" },
    ]);
    const engine = new ContextEngine({
      store,
      provider,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(engine);
    await new AgentRuntime({
      contextEngine: engine,
      tools: new ToolRegistry(),
      contextControl: { exploration: "enabled" },
    }).runBranch({ branchId: root.branchId });
    const before = (await store.exportSnapshot()).explorationClosures[0];
    const reopened = await JsonContextStore.open(file);
    expect((await reopened.exportSnapshot()).explorationClosures[0]).toEqual(
      before,
    );
    expect(before?.closedBy).toEqual({
      kind: "runtime-policy",
      reason: "final-output-with-active-scope",
    });
  });

  it("planned maintenance is cancelled when runtime stops before generation", async () => {
    const data = runtimeFixture([], { sizer: new CompactableWeightSizer() });
    const root = await startedRoot(data.engine);
    const generator = new ScriptedCompactionSummaryGenerator(["unused"]);
    const runtime = new AgentRuntime({
      contextEngine: data.engine,
      tools: new ToolRegistry(),
      contextMaintenance: { policy: FORCE_POLICY, summaryGenerator: generator },
    });
    await expect(
      runtime.runBranch({
        branchId: root.branchId,
        budget: { maxMaintenanceCalls: 0 },
      }),
    ).resolves.toMatchObject({
      status: "budget-exhausted",
      limit: "maintenance-calls",
    });
    expect(generator.calls).toHaveLength(0);
    let snapshot = await data.store.exportSnapshot();
    expect(snapshot.contextMaintenanceAttempts).toHaveLength(1);
    expect(snapshot.contextMaintenanceCompletions).toHaveLength(1);
    expect(snapshot.contextMaintenanceCompletions[0]).toMatchObject({
      status: "cancelled",
      failure: {
        name: "ContextMaintenanceCancelledError",
        code: "MAINTENANCE_BUDGET_EXHAUSTED_BEFORE_GENERATION",
      },
    });
    expect(
      typeof snapshot.contextMaintenanceCompletions[0]?.failure?.message,
    ).toBe("string");
    const attemptId = snapshot.contextMaintenanceAttempts[0]?.id;
    if (attemptId === undefined) throw new Error("missing attempt");
    await data.engine.cancelContextMaintenance({
      attemptId,
      reason: "MAINTENANCE_BUDGET_EXHAUSTED_BEFORE_GENERATION",
    });
    await expect(
      data.engine.cancelContextMaintenance({
        attemptId,
        reason: "RUNTIME_ABORTED_BEFORE_GENERATION",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    expect(
      (await data.engine.explainExecutionBranch(root.branchId)).warnings,
    ).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "MAINTENANCE_ATTEMPT_INCOMPLETE" }),
      ]),
    );

    await runtime.runBranch({
      branchId: root.branchId,
      budget: { maxMaintenanceCalls: 0 },
    });
    snapshot = await data.store.exportSnapshot();
    expect(snapshot.contextMaintenanceAttempts).toHaveLength(2);
    expect(snapshot.contextMaintenanceCompletions).toHaveLength(2);
    expect(
      (await data.engine.explainExecutionBranch(root.branchId)).warnings,
    ).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "MAINTENANCE_ATTEMPT_INCOMPLETE" }),
      ]),
    );
  });

  it("cancels the newly planned Attempt at the compaction pass limit", async () => {
    const data = runtimeFixture([], {
      sizer: new CompactableWeightSizer(100),
    });
    const root = await startedRoot(data.engine);
    const generator = new ScriptedCompactionSummaryGenerator(["large summary"]);
    const result = await new AgentRuntime({
      contextEngine: data.engine,
      tools: new ToolRegistry(),
      contextMaintenance: {
        policy: {
          ...FORCE_POLICY,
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
    const snapshot = await data.store.exportSnapshot();
    expect(snapshot.contextMaintenanceAttempts).toHaveLength(2);
    expect(snapshot.contextMaintenanceCompletions[0]).toMatchObject({
      status: "completed",
    });
    expect(snapshot.contextMaintenanceCompletions[1]).toMatchObject({
      status: "cancelled",
      failure: {
        code: "MAINTENANCE_PASS_LIMIT_REACHED_BEFORE_GENERATION",
      },
    });
  });

  it("distinguishes abort before generation from abort after generator invocation", async () => {
    const beforeController = new AbortController();
    const before = runtimeFixture([], {
      sizer: new AbortAfterMeasureSizer(beforeController),
    });
    const beforeRoot = await startedRoot(before.engine);
    const unused = new ScriptedCompactionSummaryGenerator(["unused"]);
    await expect(
      new AgentRuntime({
        contextEngine: before.engine,
        tools: new ToolRegistry(),
        contextMaintenance: { policy: FORCE_POLICY, summaryGenerator: unused },
      }).runBranch({
        branchId: beforeRoot.branchId,
        signal: beforeController.signal,
      }),
    ).resolves.toMatchObject({ status: "cancelled" });
    expect(unused.calls).toHaveLength(0);
    expect(
      (await before.store.exportSnapshot()).contextMaintenanceCompletions[0],
    ).toMatchObject({
      status: "cancelled",
      failure: { code: "RUNTIME_ABORTED_BEFORE_GENERATION" },
    });

    const duringController = new AbortController();
    const during = runtimeFixture([], { sizer: new CompactableWeightSizer() });
    const duringRoot = await startedRoot(during.engine);
    const abortingGenerator = new AbortDuringGeneration(duringController);
    await expect(
      new AgentRuntime({
        contextEngine: during.engine,
        tools: new ToolRegistry(),
        contextMaintenance: {
          policy: FORCE_POLICY,
          summaryGenerator: abortingGenerator,
        },
      }).runBranch({
        branchId: duringRoot.branchId,
        signal: duringController.signal,
      }),
    ).resolves.toMatchObject({ status: "cancelled" });
    expect(abortingGenerator.calls).toBe(1);
    expect(
      (await during.store.exportSnapshot()).contextMaintenanceCompletions[0],
    ).toMatchObject({
      status: "cancelled",
      failure: { code: "CANCELLED" },
    });
  });

  it("round-trips an explicit maintenance cancellation reason", async () => {
    const directory = await mkdtemp(join(tmpdir(), "maintenance-cancel-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const store = await JsonContextStore.open(file);
    const engine = new ContextEngine({
      store,
      contextSizer: new CompactableWeightSizer(),
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(engine);
    const decision = await engine.beginContextMaintenance({
      branchId: root.branchId,
      policy: FORCE_POLICY,
      requestId: "cancel-roundtrip",
    });
    if (decision.kind !== "planned") throw new Error("expected plan");
    await engine.cancelContextMaintenance({
      attemptId: decision.attempt.id,
      reason: "RUNTIME_ABORTED_BEFORE_GENERATION",
    });
    const reopened = new ContextEngine({
      store: await JsonContextStore.open(file),
    });
    expect(
      await reopened.getContextMaintenanceCompletion(decision.attempt.id),
    ).toMatchObject({
      status: "cancelled",
      failure: { code: "RUNTIME_ABORTED_BEFORE_GENERATION" },
    });
  });
});
