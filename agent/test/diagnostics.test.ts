import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ContextEngine,
  InMemoryContextStore,
  JsonContextStore,
  MonotonicIdGenerator,
  renderBranchExplanationText,
  type ContextCapacityPolicy,
  type ContextStore,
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

function engineWith(store: InMemoryContextStore = new InMemoryContextStore()) {
  return {
    store,
    engine: new ContextEngine({
      store,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    }),
  };
}

function withReadyStateOverride(
  store: ContextStore,
  branchId: string,
): ContextStore {
  return {
    transaction: (fn) => store.transaction(fn),
    read: (fn) =>
      store.read(async (view) =>
        fn(
          new Proxy(view, {
            get(target, property, receiver): unknown {
              if (property === "getBranch") {
                return (id: string) => {
                  const branch = target.getBranch(id);
                  return branch === undefined || branch.id !== branchId
                    ? branch
                    : { ...branch, state: { kind: "ready-for-model" } };
                };
              }
              return Reflect.get(target, property, receiver) as unknown;
            },
          }),
        ),
      ),
  };
}

const FORCE_POLICY: ContextCapacityPolicy = {
  maxInputUnits: 1_000,
  maintenanceThresholdUnits: 2,
  targetAfterCompactionUnits: 1,
  reservedOutputUnits: 0,
  reservedInterventionUnits: 0,
  minRecentUserMessages: 0,
  minimumCandidateUnits: 1,
  maxCompactionPassesPerRunBranchInvocation: 2,
};

async function authorityFixture(engine: ContextEngine) {
  const root = await startedRoot(engine);
  await engine.scheduleReminder({
    runId: root.runId,
    content: "developer reminder",
    authority: "developer",
    trigger: { kind: "before-next-model-call" },
    placement: { kind: "tail" },
    lifetime: { kind: "sticky" },
  });
  await engine.queueSteer({
    runId: root.runId,
    branchId: root.branchId,
    content: "user steer",
  });
  const prepared = await engine.prepareModelCall(root.branchId);
  const committed = await engine.commitModelOutput({
    modelCallId: prepared.modelCall.id,
    output: {
      content: "assistant history",
      toolCalls: [
        {
          id: "diagnostic-tool",
          name: "lookup",
          arguments: { secret: "must-not-appear" },
          toolRevision: "1",
        },
      ],
    },
  });
  const observation = await engine.recordToolObservation({
    toolName: "lookup",
    arguments: { secret: "must-not-appear" },
    toolRevision: "1",
    content: { privateResult: "must-not-appear" },
    resultKind: "success",
    provenance: { kind: "synthetic", reason: "diagnostic fixture" },
  });
  const closed = await engine.commitToolObservation({
    branchId: root.branchId,
    callId: "diagnostic-tool",
    observationId: observation.id,
  });
  const outputIds =
    committed.outputContextRevision.operation.kind === "append"
      ? committed.outputContextRevision.operation.insertedBlockIds
      : [];
  const actualAssistantId = outputIds[0];
  if (actualAssistantId === undefined) {
    throw new Error("missing assistant Block");
  }
  const compacted = await engine.compactBranch({
    branchId: root.branchId,
    range: {
      fromBlockId: actualAssistantId,
      throughBlockId: actualAssistantId,
    },
    summary: { content: "historical summary" },
  });
  return { root, prepared, committed, closed, compacted };
}

describe("Context Diagnostics", () => {
  it("returns root-to-target lineage and keeps content disabled by default", async () => {
    const { engine } = engineWith();
    const root = await startedRoot(engine);
    const inspection = await engine.inspectContextRevision({
      revisionId: (await engine.getBranch(root.branchId)).contextRevisionId,
    });
    expect(inspection.lineage.map((item) => item.operationKind)).toEqual([
      "initial",
      "append",
    ]);
    expect(
      inspection.blocks.every((block) => block.contentPreview === null),
    ).toBe(true);
    expect(inspection.protocol).toEqual({
      closed: true,
      pendingToolCallIds: [],
    });
  });

  it("truncates previews by Unicode code point and marks truncation", async () => {
    const { engine } = engineWith();
    const conversation = await engine.createConversation({
      mode: "interactive",
      systemInstructions: [],
    });
    const turn = await engine.createTurn({
      conversationId: conversation.id,
      parentTurnId: null,
      userContent: "😀".repeat(205),
    });
    const { rootBranch } = await engine.startRun({ turnId: turn.id });
    const inspection = await engine.inspectContextRevision({
      revisionId: rootBranch.contextRevisionId,
      includeContent: true,
    });
    const preview = inspection.blocks.find(
      (block) => block.kind === "user-message",
    );
    expect(Array.from(preview?.contentPreview ?? "")).toHaveLength(200);
    expect(preview?.contentPreviewTruncated).toBe(true);
  });

  it("uses shared authority mapping and never expands Tool payload values", async () => {
    const { engine } = engineWith();
    const data = await authorityFixture(engine);
    const inspection = await engine.inspectContextRevision({
      revisionId: data.compacted.currentRevision.id,
      includeContent: true,
    });
    const authority = Object.fromEntries(
      inspection.blocks.map((block) => [block.kind, block.authority]),
    );
    expect(authority).toMatchObject({
      "historical-summary": "user",
      reminder: "developer",
      steer: "user",
      "tool-call": "assistant",
      "tool-result": "tool",
    });
    const text = inspection.blocks
      .map((block) => block.contentPreview ?? "")
      .join("\n");
    expect(text).toContain("object(keys=secret)");
    expect(text).toContain("object(keys=privateResult)");
    expect(text).not.toContain("must-not-appear");
  });

  it("explains append, insert, Compaction, and Prefix Squash as one splice", async () => {
    const { engine } = engineWith();
    const data = await authorityFixture(engine);
    const insertDiff = await engine.diffContextRevisions({
      fromRevisionId:
        (
          await engine.getContextRevision(
            data.prepared.modelCall.inputContextRevisionId,
          )
        ).parentRevisionId ?? data.prepared.modelCall.inputContextRevisionId,
      toRevisionId: data.prepared.modelCall.inputContextRevisionId,
    });
    expect(insertDiff.relationship).toBe("from-ancestor-of-to");
    expect(insertDiff.insertedMiddleBlockIds.length).toBeGreaterThan(0);
    const compactDiff = await engine.diffContextRevisions({
      fromRevisionId: data.closed.contextRevisionId,
      toRevisionId: data.compacted.compactionRevision.id,
    });
    expect(compactDiff.removedMiddleBlockIds).toHaveLength(1);
    expect(compactDiff.insertedMiddleBlockIds).toHaveLength(1);
    expect(compactDiff.operationLineage.at(-1)?.operationKind).toBe(
      "compaction",
    );

    const squashRoot = await startedRoot(engine);
    const checkpoint = await engine.createPrefixCheckpoint({
      branchId: squashRoot.branchId,
    });
    const prepared = await engine.prepareModelCall(squashRoot.branchId);
    const explored = await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: { content: "discarded exploration" },
    });
    const squashed = await engine.squashToPrefix({
      requestId: "diagnostic-squash",
      checkpointId: checkpoint.id,
      sourceBranchId: squashRoot.branchId,
      expectedSourceHeadRevisionId: explored.branch.contextRevisionId,
      mode: { kind: "summary", content: "retained result" },
      externalEffectsAssertion: "none-or-read-only",
    });
    const squashDiff = await engine.diffContextRevisions({
      fromRevisionId: explored.branch.contextRevisionId,
      toRevisionId: squashed.resultRevision.id,
    });
    expect(squashDiff.relationship).toBe("unrelated");
    expect(squashDiff.removedMiddleBlockIds).toHaveLength(1);
    expect(squashDiff.insertedMiddleBlockIds).toHaveLength(1);

    const unrelated = await startedRoot(engine);
    expect(
      (
        await engine.diffContextRevisions({
          fromRevisionId: squashed.resultRevision.id,
          toRevisionId: (await engine.getBranch(unrelated.branchId))
            .contextRevisionId,
        })
      ).relationship,
    ).toBe("unrelated");
  });

  it("explains Exploration and Maintenance and derives warnings without mutation", async () => {
    const { engine, store } = engineWith();
    const root = await startedRoot(engine);
    const checkpoint = await engine.createPrefixCheckpoint({
      branchId: root.branchId,
    });
    const scope = await engine.openExplorationScope({
      branchId: root.branchId,
      checkpointId: checkpoint.id,
      goal: "diagnose",
      requestId: "diagnostic-open",
    });
    const prepared = await engine.prepareModelCall(root.branchId);
    const explored = await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: { content: "useful exploration" },
    });
    await engine.closeExplorationScope({
      scopeId: scope.id,
      sourceBranchId: root.branchId,
      disposition: "keep",
      requestId: "diagnostic-close",
    });
    const first = await engine.beginContextMaintenance({
      branchId: root.branchId,
      policy: FORCE_POLICY,
      requestId: "diagnostic-maintenance",
    });
    if (first.kind !== "planned") throw new Error("expected plan");
    await engine.commitContextMaintenance({
      attemptId: first.attempt.id,
      summary: "kept goal and conclusion",
      generatorIdentity: "diagnostic-generator",
    });
    const incomplete = await engine.beginContextMaintenance({
      branchId: root.branchId,
      policy: FORCE_POLICY,
      requestId: "diagnostic-incomplete",
    });
    if (incomplete.kind !== "planned") throw new Error("expected plan");
    const before = await store.exportSnapshot();
    const explanation = await engine.explainExecutionBranch(root.branchId);
    expect(explanation.explorationScopes).toHaveLength(1);
    expect(explanation.explorationClosures).toHaveLength(1);
    expect(explanation.maintenance).toHaveLength(2);
    expect(explanation.warnings).toContainEqual(
      expect.objectContaining({ code: "MAINTENANCE_ATTEMPT_INCOMPLETE" }),
    );
    expect(await store.exportSnapshot()).toEqual(before);
    expect(explored.branch.id).toBe(root.branchId);
  });

  it("warns about an inconsistent started ModelCall without repairing it", async () => {
    const { engine, store } = engineWith();
    const root = await startedRoot(engine);
    await engine.prepareModelCall(root.branchId);
    const before = await store.exportSnapshot();
    const diagnosticEngine = new ContextEngine({
      store: withReadyStateOverride(store, root.branchId),
    });

    const explanation = await diagnosticEngine.explainExecutionBranch(
      root.branchId,
    );

    expect(explanation.warnings).toContainEqual(
      expect.objectContaining({ code: "STARTED_CALL_STATE_MISMATCH" }),
    );
    expect(await store.exportSnapshot()).toEqual(before);
  });

  it("renders stable content-free debug text", async () => {
    const { engine } = engineWith();
    const root = await startedRoot(engine);
    const text = renderBranchExplanationText(
      await engine.explainExecutionBranch(root.branchId),
    );
    expect(text).toBe(`Branch branch_8
Run run_7 turn=turn_4 status=running
State ready-for-model disposition=active
Current revision revision_6
Selected branch=false run=false
Execution chain (1): branch_8
Context lineage (2): revision_2[initial] -> revision_6[append]
Model calls (0):
Safe points=0 steers=0
Reminders=0 deliveries=0
Prefix checkpoints=0 squashes=0
Exploration scopes=0 closures=0
Maintenance attempts=0 completed=0
Warnings (0):
  none
`);
    expect(text).not.toContain("Analyze this file.");
  });

  it("preserves explanation domain content across JSON reopen", async () => {
    const directory = await mkdtemp(join(tmpdir(), "diagnostics-reopen-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const first = new ContextEngine({
      store: await JsonContextStore.open(file),
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(first);
    const before = await first.explainExecutionBranch(root.branchId);
    const reopened = new ContextEngine({
      store: await JsonContextStore.open(file),
    });
    expect(await reopened.explainExecutionBranch(root.branchId)).toEqual(
      before,
    );
  });
});
