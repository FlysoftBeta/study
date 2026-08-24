import { describe, expect, it } from "vitest";
import {
  ContextEngine,
  InMemoryContextStore,
  MonotonicIdGenerator,
  validateStoreSnapshot,
  type ModelOutput,
  type ModelProvider,
} from "../src/index.js";
import { startedRoot, TestClock } from "./helpers.js";

describe("Branch operation serialization and compare-and-swap", () => {
  it("allows only one concurrent prepare to enter model-streaming", async () => {
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      store,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(engine);
    const outcomes = await Promise.allSettled([
      engine.prepareModelCall(root.branchId),
      engine.prepareModelCall(root.branchId),
    ]);

    expect(
      outcomes.filter((outcome) => outcome.status === "fulfilled"),
    ).toHaveLength(1);
    expect((await engine.getRunGraph(root.runId)).modelCalls).toHaveLength(1);
    validateStoreSnapshot(await store.exportSnapshot());
  });

  it("does not let concurrent prepare and Compaction overwrite each other's cursor", async () => {
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      store,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(engine);
    const revision = await engine.getContextRevision(
      (await engine.getBranch(root.branchId)).contextRevisionId,
    );
    const user = (
      await Promise.all(revision.blockIds.map((id) => engine.getBlock(id)))
    ).find((block) => block.kind === "user-message");
    if (user === undefined) throw new Error("expected user Block");

    const outcomes = await Promise.allSettled([
      engine.prepareModelCall(root.branchId),
      engine.compactBranch({
        branchId: root.branchId,
        range: { fromBlockId: user.id, throughBlockId: user.id },
        summary: { content: "summary" },
      }),
    ]);
    expect(
      outcomes.filter((outcome) => outcome.status === "fulfilled"),
    ).toHaveLength(1);
    const branch = await engine.getBranch(root.branchId);
    expect(branch.state.kind).toBe("model-streaming");
    expect(branch.contextRevisionId).toBe(revision.id);
    validateStoreSnapshot(await store.exportSnapshot());
  });

  it("serializes two Tool Result commits without losing either binding", async () => {
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      store,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(engine);
    const prepared = await engine.prepareModelCall(root.branchId);
    await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: {
        toolCalls: [
          {
            id: "parallel-1",
            name: "lookup",
            arguments: { key: 1 },
            toolRevision: "1",
          },
          {
            id: "parallel-2",
            name: "lookup",
            arguments: { key: 2 },
            toolRevision: "1",
          },
        ],
      },
    });
    const observations = await Promise.all(
      [1, 2].map((key) =>
        engine.recordToolObservation({
          toolName: "lookup",
          arguments: { key },
          toolRevision: "1",
          content: `value-${key}`,
          resultKind: "success",
          provenance: {
            kind: "executed",
            toolName: "lookup",
            toolRevision: "1",
            executionId: `exec-${key}`,
          },
        }),
      ),
    );

    const outcomes = await Promise.allSettled([
      engine.commitToolObservation({
        branchId: root.branchId,
        callId: "parallel-1",
        observationId: observations[0]?.id ?? "missing",
      }),
      engine.commitToolObservation({
        branchId: root.branchId,
        callId: "parallel-2",
        observationId: observations[1]?.id ?? "missing",
      }),
    ]);
    expect(outcomes.every((outcome) => outcome.status === "fulfilled")).toBe(
      true,
    );
    const branch = await engine.getBranch(root.branchId);
    const final = await engine.getContextRevision(branch.contextRevisionId);
    const results = (
      await Promise.all(final.blockIds.map((id) => engine.getBlock(id)))
    ).filter((block) => block.kind === "tool-result");
    expect(results.map((result) => result.callId).sort()).toEqual([
      "parallel-1",
      "parallel-2",
    ]);
    validateStoreSnapshot(await store.exportSnapshot());
  });

  it("does not hold the Branch lock while waiting for the Provider", async () => {
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let releaseProvider!: (output: ModelOutput) => void;
    const providerOutput = new Promise<ModelOutput>((resolve) => {
      releaseProvider = resolve;
    });
    const provider: ModelProvider = {
      name: "deferred",
      async complete() {
        markStarted();
        return providerOutput;
      },
    };
    const engine = new ContextEngine({
      provider,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(engine);
    const running = engine.runModelCall(root.branchId);
    await started;

    const steer = await engine.queueSteer({
      runId: root.runId,
      branchId: root.branchId,
      content: "queued during provider wait",
    });
    expect(steer.status).toBe("queued");
    releaseProvider({ content: "done" });
    await running;
    expect((await engine.getSteer(steer.id)).status).toBe("applied");
  });

  it("keeps a valid snapshot after a concurrent fail/commit conflict", async () => {
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      store,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(engine);
    const prepared = await engine.prepareModelCall(root.branchId);
    await Promise.allSettled([
      engine.failModelCall({
        modelCallId: prepared.modelCall.id,
        error: { name: "Error", message: "failure" },
      }),
      engine.commitModelOutput({
        modelCallId: prepared.modelCall.id,
        output: { content: "success" },
      }),
    ]);

    validateStoreSnapshot(await store.exportSnapshot());
  });
});
