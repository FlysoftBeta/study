import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ContextEngine,
  ContextInvariantError,
  ExplorationScopeAlreadyActiveError,
  InMemoryContextStore,
  JsonContextStore,
  MonotonicIdGenerator,
  StoreConflictError,
  type ContextStoreSnapshot,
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

class FailingExplorationStore extends InMemoryContextStore {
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
    throw new Error("injected exploration persistence failure");
  }
}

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

async function openedScope(engine: ContextEngine, requestId = "open-1") {
  const root = await startedRoot(engine);
  const checkpoint = await engine.createPrefixCheckpoint({
    branchId: root.branchId,
  });
  const scope = await engine.openExplorationScope({
    branchId: root.branchId,
    checkpointId: checkpoint.id,
    goal: "Investigate a read-only alternative",
    requestId,
  });
  return { root, checkpoint, scope };
}

async function appendExploration(engine: ContextEngine, branchId: string) {
  const prepared = await engine.prepareModelCall(branchId);
  return engine.commitModelOutput({
    modelCallId: prepared.modelCall.id,
    output: { content: "exploration trace that remains auditable" },
  });
}

describe("Exploration Scope manual API", () => {
  it("opens and keeps a Scope without creating a meaningless Branch", async () => {
    const { engine } = engineWith();
    const data = await openedScope(engine);
    const explored = await appendExploration(engine, data.root.branchId);
    const closure = await engine.closeExplorationScope({
      scopeId: data.scope.id,
      sourceBranchId: data.root.branchId,
      disposition: "keep",
      requestId: "close-keep",
    });

    expect(closure).toMatchObject({
      disposition: "keep",
      sourceBranchId: data.root.branchId,
      sourceHeadRevisionId: explored.branch.contextRevisionId,
      resultBranchId: data.root.branchId,
      resultRevisionId: explored.branch.contextRevisionId,
      retainedSummary: null,
      squashRecordId: null,
    });
    expect(
      await engine.getActiveExplorationScope(data.root.branchId),
    ).toBeNull();
    expect(await engine.getExplorationClosure(data.scope.id)).toEqual(closure);
  });

  it("squashes from the Prefix and retains the complete source trace", async () => {
    const { engine, store } = engineWith();
    const data = await openedScope(engine);
    const prefix = await engine.getContextRevision(
      data.checkpoint.contextRevisionId,
    );
    const explored = await appendExploration(engine, data.root.branchId);
    const closure = await engine.closeExplorationScope({
      scopeId: data.scope.id,
      sourceBranchId: data.root.branchId,
      disposition: "squash",
      retainedSummary: "Alternative rejected; continue with the stable plan.",
      externalEffectsAssertion: "none-or-read-only",
      requestId: "close-squash",
    });

    const result = await engine.getContextRevision(closure.resultRevisionId);
    expect(result.parentRevisionId).toBe(prefix.id);
    expect(result.blockIds).toHaveLength(prefix.blockIds.length + 1);
    expect(await engine.getBranch(data.root.branchId)).toMatchObject({
      contextRevisionId: explored.branch.contextRevisionId,
      disposition: { kind: "superseded-by-squash" },
    });
    expect(
      (await store.exportSnapshot()).revisions.some(
        (revision) => revision.id === explored.branch.contextRevisionId,
      ),
    ).toBe(true);
  });

  it.each(["", "   "])("rejects an empty goal %j", async (goal) => {
    const { engine } = engineWith();
    const root = await startedRoot(engine);
    const checkpoint = await engine.createPrefixCheckpoint({
      branchId: root.branchId,
    });
    await expect(
      engine.openExplorationScope({
        branchId: root.branchId,
        checkpointId: checkpoint.id,
        goal,
        requestId: "bad-goal",
      }),
    ).rejects.toBeInstanceOf(ContextInvariantError);
  });

  it("requires a non-empty squash summary and effects assertion", async () => {
    const { engine } = engineWith();
    const data = await openedScope(engine);
    await expect(
      engine.closeExplorationScope({
        scopeId: data.scope.id,
        sourceBranchId: data.root.branchId,
        disposition: "squash",
        externalEffectsAssertion: "none-or-read-only",
        requestId: "missing-summary",
      }),
    ).rejects.toBeInstanceOf(ContextInvariantError);
    await expect(
      engine.closeExplorationScope({
        scopeId: data.scope.id,
        sourceBranchId: data.root.branchId,
        disposition: "squash",
        retainedSummary: "residue",
        requestId: "missing-assertion",
      }),
    ).rejects.toBeInstanceOf(ContextInvariantError);
  });

  it("rejects summary fields on keep", async () => {
    const { engine } = engineWith();
    const data = await openedScope(engine);
    await expect(
      engine.closeExplorationScope({
        scopeId: data.scope.id,
        sourceBranchId: data.root.branchId,
        disposition: "keep",
        retainedSummary: "not allowed",
        requestId: "keep-summary",
      }),
    ).rejects.toBeInstanceOf(ContextInvariantError);
  });

  it("rejects a nested active Scope on the same Branch", async () => {
    const { engine } = engineWith();
    const data = await openedScope(engine);
    await expect(
      engine.openExplorationScope({
        branchId: data.root.branchId,
        checkpointId: data.checkpoint.id,
        goal: "nested",
        requestId: "nested-open",
      }),
    ).rejects.toBeInstanceOf(ExplorationScopeAlreadyActiveError);
  });

  it("makes identical open and close request retries idempotent", async () => {
    const { engine } = engineWith();
    const data = await openedScope(engine, "idempotent-open");
    expect(
      await engine.openExplorationScope({
        branchId: data.root.branchId,
        checkpointId: data.checkpoint.id,
        goal: "Investigate a read-only alternative",
        requestId: "idempotent-open",
      }),
    ).toEqual(data.scope);
    const input = {
      scopeId: data.scope.id,
      sourceBranchId: data.root.branchId,
      disposition: "keep" as const,
      requestId: "idempotent-close",
    };
    const first = await engine.closeExplorationScope(input);
    expect(await engine.closeExplorationScope(input)).toEqual(first);
  });

  it("conflicts when a requestId is reused for different input", async () => {
    const { engine } = engineWith();
    const data = await openedScope(engine, "same-request");
    await expect(
      engine.openExplorationScope({
        branchId: data.root.branchId,
        checkpointId: data.checkpoint.id,
        goal: "different goal",
        requestId: "same-request",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
  });

  it("conflicts when an already closed Scope receives a different close request", async () => {
    const { engine } = engineWith();
    const data = await openedScope(engine);
    await engine.closeExplorationScope({
      scopeId: data.scope.id,
      sourceBranchId: data.root.branchId,
      disposition: "keep",
      requestId: "first-close",
    });
    await expect(
      engine.closeExplorationScope({
        scopeId: data.scope.id,
        sourceBranchId: data.root.branchId,
        disposition: "keep",
        requestId: "second-close",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
  });

  it("rejects cross-Run and cross-Branch checkpoint references", async () => {
    const { engine } = engineWith();
    const first = await startedRoot(engine);
    const second = await startedRoot(engine);
    const foreign = await engine.createPrefixCheckpoint({
      branchId: second.branchId,
    });
    await expect(
      engine.openExplorationScope({
        branchId: first.branchId,
        checkpointId: foreign.id,
        goal: "cross run",
        requestId: "cross-run",
      }),
    ).rejects.toBeInstanceOf(ContextInvariantError);

    const prepared = await engine.prepareModelCall(first.branchId);
    await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: {
        toolCalls: [
          {
            id: "fork-tool",
            name: "lookup",
            arguments: {},
            toolRevision: "1",
          },
        ],
      },
    });
    const observation = await engine.recordToolObservation({
      toolName: "lookup",
      arguments: {},
      toolRevision: "1",
      content: "read only",
      resultKind: "success",
      provenance: { kind: "synthetic", reason: "test branch" },
    });
    const sibling = await engine.branchWithToolObservation({
      sourceBranchId: first.branchId,
      callId: "fork-tool",
      observationId: observation.id,
    });
    const siblingCheckpoint = await engine.createPrefixCheckpoint({
      branchId: sibling.id,
    });
    await engine.commitToolObservation({
      branchId: first.branchId,
      callId: "fork-tool",
      observationId: observation.id,
    });
    await expect(
      engine.openExplorationScope({
        branchId: first.branchId,
        checkpointId: siblingCheckpoint.id,
        goal: "cross branch",
        requestId: "cross-branch",
      }),
    ).rejects.toBeInstanceOf(ContextInvariantError);
  });

  it("rejects terminal and superseded Branches", async () => {
    const terminal = engineWith();
    const root = await startedRoot(terminal.engine);
    const checkpoint = await terminal.engine.createPrefixCheckpoint({
      branchId: root.branchId,
    });
    await terminal.engine.cancelRun({ runId: root.runId, reason: "stop" });
    await expect(
      terminal.engine.openExplorationScope({
        branchId: root.branchId,
        checkpointId: checkpoint.id,
        goal: "too late",
        requestId: "terminal-open",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);

    const superseded = engineWith();
    const data = await openedScope(superseded.engine);
    await appendExploration(superseded.engine, data.root.branchId);
    await superseded.engine.closeExplorationScope({
      scopeId: data.scope.id,
      sourceBranchId: data.root.branchId,
      disposition: "squash",
      retainedSummary: "done",
      externalEffectsAssertion: "none-or-read-only",
      requestId: "supersede-close",
    });
    await expect(
      superseded.engine.openExplorationScope({
        branchId: data.root.branchId,
        checkpointId: data.checkpoint.id,
        goal: "too late",
        requestId: "superseded-open",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
  });

  it("derives active and closed state identically after JSON reopen", async () => {
    const directory = await mkdtemp(join(tmpdir(), "exploration-scope-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const firstStore = await JsonContextStore.open(file);
    const first = new ContextEngine({
      store: firstStore,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const data = await openedScope(first);

    const reopened = new ContextEngine({
      store: await JsonContextStore.open(file),
    });
    expect(
      await reopened.getActiveExplorationScope(data.root.branchId),
    ).toEqual(data.scope);
    const closure = await reopened.closeExplorationScope({
      scopeId: data.scope.id,
      sourceBranchId: data.root.branchId,
      disposition: "keep",
      requestId: "close-after-reopen",
    });
    const twice = new ContextEngine({
      store: await JsonContextStore.open(file),
    });
    expect(
      await twice.getActiveExplorationScope(data.root.branchId),
    ).toBeNull();
    expect(await twice.getExplorationClosure(data.scope.id)).toEqual(closure);
  });

  it("rolls back Closure, Prefix Squash, result Branch, and request ledger together", async () => {
    const store = new FailingExplorationStore();
    const { engine } = engineWith(store);
    const data = await openedScope(engine);
    await appendExploration(engine, data.root.branchId);
    const before = await store.exportSnapshot();
    store.failNextPersistence();
    await expect(
      engine.closeExplorationScope({
        scopeId: data.scope.id,
        sourceBranchId: data.root.branchId,
        disposition: "squash",
        retainedSummary: "must roll back",
        externalEffectsAssertion: "none-or-read-only",
        requestId: "rollback-close",
      }),
    ).rejects.toThrow("injected exploration persistence failure");
    expect(await store.exportSnapshot()).toEqual(before);
    expect(await engine.getExplorationClosure(data.scope.id)).toBeNull();
    expect(await engine.getActiveExplorationScope(data.root.branchId)).toEqual(
      data.scope,
    );
  });
});
