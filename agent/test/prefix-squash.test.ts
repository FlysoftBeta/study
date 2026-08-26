import { describe, expect, it } from "vitest";
import {
  AgentRuntime,
  ContextEngine,
  ContextInvariantError,
  EXPLORATION_SUMMARY_BOUNDARY,
  InMemoryContextStore,
  InvalidRunStateTransitionError,
  MAX_EXPLORATION_SUMMARY_BYTES,
  MonotonicIdGenerator,
  PrefixSquashRetentionPolicyError,
  ScriptedModelProvider,
  StoreConflictError,
  ToolRegistry,
  type ContextStoreSnapshot,
  type ModelOutput,
} from "../src/index.js";
import { startedRoot, TestClock } from "./helpers.js";

class FailingPrefixSquashStore extends InMemoryContextStore {
  private failNext = false;

  public failNextPersistence(): void {
    this.failNext = true;
  }

  protected override async persistBeforeCommit(
    snapshot: ContextStoreSnapshot,
  ): Promise<void> {
    void snapshot;
    if (!this.failNext) return;
    this.failNext = false;
    throw new Error("injected Prefix Squash persistence failure");
  }
}

function fixture(
  outputs: readonly ModelOutput[] = [],
  store: InMemoryContextStore = new InMemoryContextStore(),
): {
  readonly engine: ContextEngine;
  readonly provider: ScriptedModelProvider;
  readonly store: InMemoryContextStore;
} {
  const provider = new ScriptedModelProvider(outputs);
  return {
    provider,
    store,
    engine: new ContextEngine({
      store,
      provider,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    }),
  };
}

async function closedToolExploration(engine: ContextEngine): Promise<{
  readonly root: Awaited<ReturnType<typeof startedRoot>>;
  readonly checkpoint: Awaited<
    ReturnType<ContextEngine["createPrefixCheckpoint"]>
  >;
  readonly prefix: Awaited<ReturnType<ContextEngine["getContextRevision"]>>;
  readonly firstModelCallId: string;
  readonly secondModelCallId: string;
  readonly observationId: string;
  readonly sourceBeforeSquash: Awaited<ReturnType<ContextEngine["getBranch"]>>;
}> {
  const root = await startedRoot(engine);
  const checkpoint = await engine.createPrefixCheckpoint({
    branchId: root.branchId,
  });
  const prefix = await engine.getContextRevision(checkpoint.contextRevisionId);
  const first = await engine.prepareModelCall(root.branchId);
  await engine.commitModelOutput({
    modelCallId: first.modelCall.id,
    output: {
      content: "discarded assistant analysis",
      continuation: { token: "source-continuation" },
      toolCalls: [
        {
          id: "exploration-tool",
          name: "lookup",
          arguments: { query: "bad path" },
          toolRevision: "1",
        },
      ],
    },
  });
  await engine.startTool(root.branchId, "exploration-tool");
  const observation = await engine.recordToolObservation({
    toolName: "lookup",
    arguments: { query: "bad path" },
    toolRevision: "1",
    content: { garbage: "discarded tool result" },
    resultKind: "success",
    provenance: {
      kind: "executed",
      toolName: "lookup",
      toolRevision: "1",
      executionId: "read-only-exploration",
    },
  });
  await engine.commitToolObservation({
    branchId: root.branchId,
    callId: "exploration-tool",
    observationId: observation.id,
  });
  const second = await engine.prepareModelCall(root.branchId);
  await engine.commitModelOutput({
    modelCallId: second.modelCall.id,
    output: {
      content: "discarded invalid conclusion",
      continuation: { token: "source-head-continuation" },
    },
  });
  return {
    root,
    checkpoint,
    prefix,
    firstModelCallId: first.modelCall.id,
    secondModelCallId: second.modelCall.id,
    observationId: observation.id,
    sourceBeforeSquash: await engine.getBranch(root.branchId),
  };
}

function discardInput(
  data: Awaited<ReturnType<typeof closedToolExploration>>,
  requestId = "discard-request",
) {
  return {
    requestId,
    checkpointId: data.checkpoint.id,
    sourceBranchId: data.root.branchId,
    expectedSourceHeadRevisionId: data.sourceBeforeSquash.contextRevisionId,
    mode: { kind: "discard" as const },
    externalEffectsAssertion: "none-or-read-only" as const,
  };
}

describe("Prefix Checkpoint and Squash", () => {
  it("discards a closed Model/Tool exploration by deriving a no-op Revision directly from P", async () => {
    const { engine, store } = fixture();
    const data = await closedToolExploration(engine);
    const turnBefore = await engine.getTurn(data.root.turnId);
    const sourceMessages = await engine.getMaterializedContext(
      data.sourceBeforeSquash.contextRevisionId,
    );
    expect(JSON.stringify(sourceMessages)).toContain("discarded tool result");

    const result = await engine.squashToPrefix(discardInput(data));
    expect(result.resultRevision).toMatchObject({
      parentRevisionId: data.prefix.id,
      blockIds: data.prefix.blockIds,
      operation: {
        kind: "prefix-squash",
        checkpointId: data.checkpoint.id,
        sourceBranchId: data.root.branchId,
        sourceHeadRevisionId: data.sourceBeforeSquash.contextRevisionId,
        mode: "discard",
        summaryBlockId: null,
      },
    });
    expect(result.resultRevision.id).not.toBe(data.prefix.id);
    expect(result.resultBranch).toMatchObject({
      runId: data.root.runId,
      parentBranchId: data.root.branchId,
      contextRevisionId: result.resultRevision.id,
      forkReason: "prefix-squash",
      state: { kind: "ready-for-model" },
      disposition: { kind: "active" },
    });
    expect(result.sourceBranch.contextRevisionId).toBe(
      data.sourceBeforeSquash.contextRevisionId,
    );
    expect(result.sourceBranch.state).toEqual(data.sourceBeforeSquash.state);
    expect(result.sourceBranch.disposition).toEqual({
      kind: "superseded-by-squash",
      squashId: result.record.id,
      resultBranchId: result.resultBranch.id,
    });
    expect(
      await engine.getMaterializedContext(result.resultRevision.id),
    ).toEqual(await engine.getMaterializedContext(data.prefix.id));

    const graph = await engine.getRunGraph(data.root.runId);
    expect(graph.modelCalls.map((call) => call.id)).toEqual([
      data.firstModelCallId,
      data.secondModelCallId,
    ]);
    expect(await engine.getObservation(data.observationId)).toMatchObject({
      content: { garbage: "discarded tool result" },
    });
    expect(graph.branches).toHaveLength(2);
    expect(
      graph.branches.every((branch) => branch.runId === data.root.runId),
    ).toBe(true);
    expect(await engine.getTurn(data.root.turnId)).toEqual(turnBefore);
    expect((await store.exportSnapshot()).revisions).toContainEqual(
      expect.objectContaining({
        id: data.sourceBeforeSquash.contextRevisionId,
      }),
    );
  });

  it("retains exactly one low-authority user residue without source exploration text", async () => {
    const { engine } = fixture();
    const data = await closedToolExploration(engine);
    const content = "Keep only: lookup path B is worth trying.";
    const result = await engine.squashToPrefix({
      ...discardInput(data, "summary-request"),
      mode: { kind: "summary", content },
    });
    expect(result.record.mode).toBe("summary");
    expect(typeof result.record.summaryBlockId).toBe("string");
    expect(result.resultRevision.blockIds).toEqual([
      ...data.prefix.blockIds,
      result.record.summaryBlockId,
    ]);
    const summary = await engine.getBlock(result.record.summaryBlockId ?? "");
    expect(summary).toMatchObject({
      kind: "exploration-summary",
      content,
      origin: {
        kind: "prefix-squash",
        checkpointId: data.checkpoint.id,
        sourceBranchId: data.root.branchId,
        sourceHeadRevisionId: data.sourceBeforeSquash.contextRevisionId,
      },
    });
    const messages = await engine.getMaterializedContext(
      result.resultRevision.id,
    );
    const lastMessage = messages.at(-1);
    expect(lastMessage?.role).toBe("user");
    if (lastMessage?.role !== "user") {
      throw new Error("Expected Exploration Summary to render as user data.");
    }
    expect(lastMessage.content).toContain(EXPLORATION_SUMMARY_BOUNDARY);
    const materialized = JSON.stringify(messages);
    expect(materialized).toContain(content);
    expect(materialized).not.toContain("discarded assistant analysis");
    expect(materialized).not.toContain("discarded tool result");
    expect(materialized).not.toContain("discarded invalid conclusion");
  });

  it("makes Runtime stop on the source and lets the result run without continuation reuse", async () => {
    const { engine, provider } = fixture();
    const data = await closedToolExploration(engine);
    const squashed = await engine.squashToPrefix(discardInput(data));
    provider.enqueue({ content: "fresh result" });
    let toolExecutions = 0;
    const tools = new ToolRegistry();
    tools.register({
      name: "lookup",
      revision: "1",
      retryMode: "read-only",
      async execute() {
        toolExecutions += 1;
        return { kind: "success", content: "unexpected" };
      },
    });
    const runtime = new AgentRuntime({ contextEngine: engine, tools });

    expect(await runtime.runBranch({ branchId: data.root.branchId })).toEqual({
      status: "superseded",
      runId: data.root.runId,
      branchId: data.root.branchId,
      resultBranchId: squashed.resultBranch.id,
      squashId: squashed.record.id,
    });
    expect(provider.calls).toHaveLength(0);
    expect(toolExecutions).toBe(0);

    expect(
      await runtime.runBranch({ branchId: squashed.resultBranch.id }),
    ).toMatchObject({
      status: "completed",
      branchId: squashed.resultBranch.id,
    });
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]?.continuation).toBeNull();
    const wire = JSON.stringify(provider.calls[0]?.messages);
    expect(wire).not.toContain("discarded assistant analysis");
    expect(wire).not.toContain("discarded tool result");
    expect(wire).not.toContain("discarded invalid conclusion");
  });

  it("rejects every Branch-advancing API after source supersession", async () => {
    const { engine } = fixture();
    const data = await closedToolExploration(engine);
    await engine.squashToPrefix(discardInput(data));
    const assertSuperseded = async (operation: Promise<unknown>) => {
      await expect(operation).rejects.toBeInstanceOf(StoreConflictError);
    };

    await assertSuperseded(engine.prepareModelCall(data.root.branchId));
    await assertSuperseded(engine.runModelCall(data.root.branchId));
    await assertSuperseded(
      engine.commitModelOutput({
        modelCallId: data.secondModelCallId,
        output: {
          content: "discarded invalid conclusion",
          continuation: { token: "source-head-continuation" },
        },
      }),
    );
    await assertSuperseded(
      engine.startTool(data.root.branchId, "exploration-tool"),
    );
    await assertSuperseded(
      engine.commitToolObservation({
        branchId: data.root.branchId,
        callId: "exploration-tool",
        observationId: data.observationId,
      }),
    );
    await assertSuperseded(
      engine.compactBranch({
        branchId: data.root.branchId,
        range: {
          fromBlockId: data.prefix.blockIds[0] ?? "missing",
          throughBlockId: data.prefix.blockIds[0] ?? "missing",
        },
        summary: { content: "must not compact" },
      }),
    );
    await assertSuperseded(
      engine.queueSteer({
        runId: data.root.runId,
        branchId: data.root.branchId,
        content: "must not queue",
      }),
    );
    await assertSuperseded(engine.completeBranch(data.root.branchId));
    await assertSuperseded(
      engine.failBranch({
        branchId: data.root.branchId,
        error: { name: "No", message: "must not fail" },
      }),
    );
    await assertSuperseded(
      engine.createPrefixCheckpoint({ branchId: data.root.branchId }),
    );
  });

  it("rejects a non-ancestor checkpoint and a checkpoint from another Run", async () => {
    const { engine } = fixture();
    const root = await startedRoot(engine);
    const prepared = await engine.prepareModelCall(root.branchId);
    await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: {
        toolCalls: [
          {
            id: "fork-call",
            name: "lookup",
            arguments: {},
            toolRevision: "1",
          },
        ],
      },
    });
    const observationA = await engine.recordToolObservation({
      toolName: "lookup",
      arguments: {},
      toolRevision: "1",
      content: "A",
      resultKind: "success",
      provenance: { kind: "synthetic", reason: "alternative A" },
    });
    const sibling = await engine.branchWithToolObservation({
      sourceBranchId: root.branchId,
      callId: "fork-call",
      observationId: observationA.id,
    });
    const checkpoint = await engine.createPrefixCheckpoint({
      branchId: sibling.id,
    });
    const observationB = await engine.recordToolObservation({
      toolName: "lookup",
      arguments: {},
      toolRevision: "1",
      content: "B",
      resultKind: "success",
      provenance: { kind: "synthetic", reason: "alternative B" },
    });
    const source = await engine.commitToolObservation({
      branchId: root.branchId,
      callId: "fork-call",
      observationId: observationB.id,
    });
    await expect(
      engine.squashToPrefix({
        requestId: "non-ancestor",
        checkpointId: checkpoint.id,
        sourceBranchId: source.id,
        expectedSourceHeadRevisionId: source.contextRevisionId,
        mode: { kind: "discard" },
        externalEffectsAssertion: "none-or-read-only",
      }),
    ).rejects.toMatchObject({
      code: "REVISION_LINEAGE_ERROR",
      details: { reason: "not-ancestor" },
    });

    const other = await startedRoot(engine);
    const otherCheckpoint = await engine.createPrefixCheckpoint({
      branchId: other.branchId,
    });
    await expect(
      engine.squashToPrefix({
        requestId: "cross-run",
        checkpointId: otherCheckpoint.id,
        sourceBranchId: source.id,
        expectedSourceHeadRevisionId: source.contextRevisionId,
        mode: { kind: "discard" },
        externalEffectsAssertion: "none-or-read-only",
      }),
    ).rejects.toBeInstanceOf(ContextInvariantError);
  });

  it("rejects streaming, unresolved pending, and running Tool source states", async () => {
    const streaming = fixture();
    const streamingRoot = await startedRoot(streaming.engine);
    const streamingCheckpoint = await streaming.engine.createPrefixCheckpoint({
      branchId: streamingRoot.branchId,
    });
    await streaming.engine.prepareModelCall(streamingRoot.branchId);
    const streamingBranch = await streaming.engine.getBranch(
      streamingRoot.branchId,
    );
    await expect(
      streaming.engine.squashToPrefix({
        requestId: "streaming",
        checkpointId: streamingCheckpoint.id,
        sourceBranchId: streamingRoot.branchId,
        expectedSourceHeadRevisionId: streamingBranch.contextRevisionId,
        mode: { kind: "discard" },
        externalEffectsAssertion: "none-or-read-only",
      }),
    ).rejects.toBeInstanceOf(InvalidRunStateTransitionError);

    const pending = fixture();
    const pendingRoot = await startedRoot(pending.engine);
    const pendingCheckpoint = await pending.engine.createPrefixCheckpoint({
      branchId: pendingRoot.branchId,
    });
    const prepared = await pending.engine.prepareModelCall(
      pendingRoot.branchId,
    );
    await pending.engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: {
        toolCalls: [
          {
            id: "pending-call",
            name: "lookup",
            arguments: {},
            toolRevision: "1",
          },
        ],
      },
    });
    const pendingBranch = await pending.engine.getBranch(pendingRoot.branchId);
    await expect(
      pending.engine.createPrefixCheckpoint({ branchId: pendingRoot.branchId }),
    ).rejects.toBeInstanceOf(InvalidRunStateTransitionError);
    await expect(
      pending.engine.squashToPrefix({
        requestId: "pending",
        checkpointId: pendingCheckpoint.id,
        sourceBranchId: pendingRoot.branchId,
        expectedSourceHeadRevisionId: pendingBranch.contextRevisionId,
        mode: { kind: "discard" },
        externalEffectsAssertion: "none-or-read-only",
      }),
    ).rejects.toBeInstanceOf(InvalidRunStateTransitionError);

    await pending.engine.startTool(pendingRoot.branchId, "pending-call");
    const runningBranch = await pending.engine.getBranch(pendingRoot.branchId);
    await expect(
      pending.engine.squashToPrefix({
        requestId: "running",
        checkpointId: pendingCheckpoint.id,
        sourceBranchId: pendingRoot.branchId,
        expectedSourceHeadRevisionId: runningBranch.contextRevisionId,
        mode: { kind: "discard" },
        externalEffectsAssertion: "none-or-read-only",
      }),
    ).rejects.toBeInstanceOf(InvalidRunStateTransitionError);
  });

  it.each([
    { lifetime: "sticky" as const, requestId: "sticky-reminder" },
    { lifetime: "one-model-call" as const, requestId: "expired-reminder" },
  ])(
    "detects a $lifetime Reminder anywhere on the complete Revision path",
    async ({ lifetime, requestId }) => {
      const { engine } = fixture();
      const root = await startedRoot(engine);
      const checkpoint = await engine.createPrefixCheckpoint({
        branchId: root.branchId,
      });
      await engine.scheduleReminder({
        runId: root.runId,
        content: "must not be silently discarded",
        authority: "developer",
        trigger: { kind: "before-next-model-call" },
        placement: { kind: "tail" },
        lifetime: { kind: lifetime },
      });
      const prepared = await engine.prepareModelCall(root.branchId);
      const committed = await engine.commitModelOutput({
        modelCallId: prepared.modelCall.id,
        output: { content: "exploration" },
      });
      const operation = () =>
        engine.squashToPrefix({
          requestId,
          checkpointId: checkpoint.id,
          sourceBranchId: root.branchId,
          expectedSourceHeadRevisionId: committed.branch.contextRevisionId,
          mode: { kind: "discard" },
          externalEffectsAssertion: "none-or-read-only",
        });
      await expect(operation()).rejects.toHaveProperty(
        "code",
        "PREFIX_SQUASH_REQUIRES_RETENTION_POLICY",
      );
      await expect(operation()).rejects.toHaveProperty(
        "details.offendingKinds",
        ["reminder"],
      );
    },
  );

  it("rejects a Steer suffix with structured retention details", async () => {
    const { engine } = fixture();
    const root = await startedRoot(engine);
    const checkpoint = await engine.createPrefixCheckpoint({
      branchId: root.branchId,
    });
    const prepared = await engine.prepareModelCall(root.branchId);
    await engine.queueSteer({
      runId: root.runId,
      branchId: root.branchId,
      content: "new user direction",
    });
    const committed = await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: { content: "exploration" },
    });
    await expect(
      engine.squashToPrefix({
        requestId: "steer-barrier",
        checkpointId: checkpoint.id,
        sourceBranchId: root.branchId,
        expectedSourceHeadRevisionId: committed.branch.contextRevisionId,
        mode: { kind: "discard" },
        externalEffectsAssertion: "none-or-read-only",
      }),
    ).rejects.toBeInstanceOf(PrefixSquashRetentionPolicyError);
  });

  it("validates summary size and requestId idempotency", async () => {
    const { engine } = fixture();
    const data = await closedToolExploration(engine);
    const base = discardInput(data, "stable-request");
    await expect(
      engine.squashToPrefix({
        ...base,
        requestId: "empty-summary",
        mode: { kind: "summary", content: "   " },
      }),
    ).rejects.toBeInstanceOf(ContextInvariantError);
    await expect(
      engine.squashToPrefix({
        ...base,
        requestId: "large-summary",
        mode: {
          kind: "summary",
          content: "x".repeat(MAX_EXPLORATION_SUMMARY_BYTES + 1),
        },
      }),
    ).rejects.toMatchObject({
      details: { maxBytes: MAX_EXPLORATION_SUMMARY_BYTES },
    });

    const first = await engine.squashToPrefix(base);
    const repeated = await engine.squashToPrefix(base);
    expect(repeated).toEqual(first);
    expect(repeated.resultBranch.id).toBe(first.resultBranch.id);
    expect(await engine.listPrefixSquashesByRun(data.root.runId)).toEqual([
      first.record,
    ]);
    expect(await engine.getPrefixCheckpoint(data.checkpoint.id)).toEqual(
      data.checkpoint,
    );
    expect(await engine.getPrefixSquash(first.record.id)).toEqual(first.record);
    await expect(
      engine.squashToPrefix({
        ...base,
        mode: { kind: "summary", content: "different" },
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
  });

  it("rolls back result entities and source disposition when persistence fails", async () => {
    const store = new FailingPrefixSquashStore();
    const { engine } = fixture([], store);
    const data = await closedToolExploration(engine);
    const before = await store.exportSnapshot();
    store.failNextPersistence();
    await expect(engine.squashToPrefix(discardInput(data))).rejects.toThrow(
      "injected Prefix Squash persistence failure",
    );
    expect(await store.exportSnapshot()).toEqual(before);
    expect(await engine.getBranch(data.root.branchId)).toEqual(
      data.sourceBeforeSquash,
    );
    expect(await engine.listPrefixSquashesByRun(data.root.runId)).toEqual([]);
  });

  it("keeps Compaction ancestry distinct from Prefix Squash ancestry", async () => {
    const compactedFixture = fixture();
    const compactRoot = await startedRoot(compactedFixture.engine);
    const prepared = await compactedFixture.engine.prepareModelCall(
      compactRoot.branchId,
    );
    const committed = await compactedFixture.engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: { content: "compact me" },
    });
    const assistantId =
      committed.outputContextRevision.operation.kind === "append"
        ? committed.outputContextRevision.operation.insertedBlockIds[0]
        : undefined;
    if (assistantId === undefined) throw new Error("missing assistant Block");
    const compacted = await compactedFixture.engine.compactBranch({
      branchId: compactRoot.branchId,
      range: { fromBlockId: assistantId, throughBlockId: assistantId },
      summary: { content: "ordinary compaction" },
    });
    expect(compacted.compactionRevision.parentRevisionId).toBe(
      committed.branch.contextRevisionId,
    );
    expect(compacted.compactionRevision.operation.kind).toBe("compaction");

    const squashFixture = fixture();
    const explored = await closedToolExploration(squashFixture.engine);
    const squashed = await squashFixture.engine.squashToPrefix(
      discardInput(explored),
    );
    expect(squashed.resultRevision.parentRevisionId).toBe(explored.prefix.id);
    expect(squashed.resultRevision.parentRevisionId).not.toBe(
      explored.sourceBeforeSquash.contextRevisionId,
    );
    expect(squashed.resultRevision.operation.kind).toBe("prefix-squash");
  });
});
