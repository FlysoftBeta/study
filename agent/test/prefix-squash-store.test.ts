import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentRuntime,
  ContextEngine,
  ContextInvariantError,
  InMemoryContextStore,
  JsonContextStore,
  MonotonicIdGenerator,
  ScriptedModelProvider,
  StoreConflictError,
  ToolRegistry,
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

async function createDiscardedExploration(
  engine: ContextEngine,
  requestId = "persisted-discard",
) {
  const root = await startedRoot(engine);
  const checkpoint = await engine.createPrefixCheckpoint({
    branchId: root.branchId,
  });
  const prepared = await engine.prepareModelCall(root.branchId);
  const committed = await engine.commitModelOutput({
    modelCallId: prepared.modelCall.id,
    output: {
      content: "persistent discarded exploration",
      continuation: { token: "must-not-cross-squash" },
    },
  });
  const squashed = await engine.squashToPrefix({
    requestId,
    checkpointId: checkpoint.id,
    sourceBranchId: root.branchId,
    expectedSourceHeadRevisionId: committed.branch.contextRevisionId,
    mode: { kind: "discard" },
    externalEffectsAssertion: "none-or-read-only",
  });
  return { root, checkpoint, committed, squashed };
}

describe("Prefix Squash persistence invariants", () => {
  it("reopens checkpoint, audit, dispositions, and independently executable result", async () => {
    const directory = await mkdtemp(join(tmpdir(), "prefix-squash-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const firstStore = await JsonContextStore.open(file);
    const firstEngine = new ContextEngine({
      store: firstStore,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const data = await createDiscardedExploration(firstEngine);

    const provider = new ScriptedModelProvider([
      { content: "fresh after reopen" },
    ]);
    const reopenedStore = await JsonContextStore.open(file);
    const reopened = new ContextEngine({ store: reopenedStore, provider });
    expect(await reopened.getPrefixCheckpoint(data.checkpoint.id)).toEqual(
      data.checkpoint,
    );
    expect(await reopened.getPrefixSquash(data.squashed.record.id)).toEqual(
      data.squashed.record,
    );
    expect(await reopened.getBranch(data.root.branchId)).toMatchObject({
      contextRevisionId: data.committed.branch.contextRevisionId,
      disposition: {
        kind: "superseded-by-squash",
        squashId: data.squashed.record.id,
        resultBranchId: data.squashed.resultBranch.id,
      },
    });
    await expect(
      reopened.prepareModelCall(data.root.branchId),
    ).rejects.toBeInstanceOf(StoreConflictError);

    const runtime = new AgentRuntime({
      contextEngine: reopened,
      tools: new ToolRegistry(),
    });
    expect(
      await runtime.runBranch({ branchId: data.root.branchId }),
    ).toMatchObject({
      status: "superseded",
      resultBranchId: data.squashed.resultBranch.id,
    });
    expect(
      await runtime.runBranch({ branchId: data.squashed.resultBranch.id }),
    ).toMatchObject({ status: "completed" });
    expect(provider.calls[0]?.continuation).toBeNull();
    expect(JSON.stringify(provider.calls[0]?.messages)).not.toContain(
      "persistent discarded exploration",
    );
    const persisted = JSON.parse(await readFile(file, "utf8")) as {
      readonly schemaVersion?: unknown;
      readonly prefixCheckpoints?: readonly unknown[];
      readonly prefixSquashes?: readonly unknown[];
    };
    expect(persisted.schemaVersion).toBe(5);
    expect(persisted.prefixCheckpoints).toHaveLength(1);
    expect(persisted.prefixSquashes).toHaveLength(1);
  });

  it("rejects snapshots with a wrong result parent, cross-Run record, or wrong source disposition", async () => {
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      store,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const data = await createDiscardedExploration(engine);
    const other = await startedRoot(engine);
    const snapshot = await store.exportSnapshot();

    expect(
      () =>
        new InMemoryContextStore({
          ...snapshot,
          revisions: snapshot.revisions.map((revision) =>
            revision.id === data.squashed.resultRevision.id
              ? {
                  ...revision,
                  parentRevisionId: data.committed.branch.contextRevisionId,
                }
              : revision,
          ),
        }),
    ).toThrow(ContextInvariantError);

    expect(
      () =>
        new InMemoryContextStore({
          ...snapshot,
          prefixSquashes: snapshot.prefixSquashes.map((record) =>
            record.id === data.squashed.record.id
              ? { ...record, runId: other.runId }
              : record,
          ),
        }),
    ).toThrow(ContextInvariantError);

    expect(
      () =>
        new InMemoryContextStore({
          ...snapshot,
          branches: snapshot.branches.map((branch) =>
            branch.id === data.root.branchId
              ? { ...branch, disposition: { kind: "active" as const } }
              : branch,
          ),
        }),
    ).toThrow(ContextInvariantError);
  });
});
