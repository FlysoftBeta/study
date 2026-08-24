import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ContextEngine,
  JsonContextStore,
  MonotonicIdGenerator,
  StoreConflictError,
  type ModelProvider,
} from "../src/index.js";
import { startedRoot, TestClock, testEngine } from "./helpers.js";

const temporaryDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true })),
  );
});

describe("Model Call failure, cancellation, and recovery", () => {
  it("marks provider failures and permits a fresh prepare", async () => {
    const provider: ModelProvider = {
      name: "throwing",
      async complete() {
        throw new Error("provider unavailable");
      },
    };
    const engine = new ContextEngine({
      provider,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(engine);

    await expect(engine.runModelCall(root.branchId)).rejects.toThrow(
      "provider unavailable",
    );
    const graph = await engine.getRunGraph(root.runId);
    expect(graph.modelCalls).toHaveLength(1);
    expect(graph.modelCalls[0]).toMatchObject({
      status: "failed",
      failure: { name: "Error", message: "provider unavailable" },
      outputContextRevisionId: null,
      completionSafePointId: null,
    });
    expect(await engine.getBranch(root.branchId)).toMatchObject({
      state: { kind: "ready-for-model" },
    });

    const retry = await engine.prepareModelCall(root.branchId);
    expect(retry.modelCall.id).not.toBe(graph.modelCalls[0]?.id);
  });

  it("marks an AbortSignal-driven provider failure as cancelled", async () => {
    const provider: ModelProvider = {
      name: "abort-aware",
      async complete(input) {
        if (input.signal?.aborted === true) throw input.signal.reason;
        throw new Error("expected an aborted signal");
      },
    };
    const engine = new ContextEngine({
      provider,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(engine);
    const controller = new AbortController();
    controller.abort(new DOMException("stop", "AbortError"));

    await expect(
      engine.runModelCall(root.branchId, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect((await engine.getRunGraph(root.runId)).modelCalls[0]).toMatchObject({
      status: "cancelled",
      failure: null,
      cancellationReason: "stop",
    });
    expect((await engine.getBranch(root.branchId)).state.kind).toBe(
      "ready-for-model",
    );
  });

  it("recovers a persisted started/streaming pair after an explicit JSON-store restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "context-recovery-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const first = new ContextEngine({
      store: await JsonContextStore.open(file),
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(first);
    const interrupted = await first.prepareModelCall(root.branchId);

    const reopened = new ContextEngine({
      store: await JsonContextStore.open(file),
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    expect((await reopened.getBranch(root.branchId)).state.kind).toBe(
      "model-streaming",
    );
    const report = await reopened.recoverInterruptedExecutions();
    expect(report.recoveredModelCallIds).toEqual([interrupted.modelCall.id]);
    expect(report.recoveredBranchIds).toEqual([root.branchId]);
    expect(
      (await reopened.getRunGraph(root.runId)).modelCalls[0],
    ).toMatchObject({
      status: "failed",
      failure: { code: "INTERRUPTED_BY_RESTART" },
    });
    expect((await reopened.getBranch(root.branchId)).state.kind).toBe(
      "ready-for-model",
    );
    await expect(
      reopened.prepareModelCall(root.branchId),
    ).resolves.toBeDefined();
  });

  it("makes repeated matching fail and cancel submissions idempotent", async () => {
    const failedFixture = testEngine();
    const failedRoot = await startedRoot(failedFixture.engine);
    const failed = await failedFixture.engine.prepareModelCall(
      failedRoot.branchId,
    );
    const error = { name: "Error", message: "failed", code: "PROVIDER" };
    const firstFailure = await failedFixture.engine.failModelCall({
      modelCallId: failed.modelCall.id,
      error,
    });
    const secondFailure = await failedFixture.engine.failModelCall({
      modelCallId: failed.modelCall.id,
      error,
    });
    expect(secondFailure).toEqual(firstFailure);

    const cancelledFixture = testEngine();
    const cancelledRoot = await startedRoot(cancelledFixture.engine);
    const cancelled = await cancelledFixture.engine.prepareModelCall(
      cancelledRoot.branchId,
    );
    const firstCancellation = await cancelledFixture.engine.cancelModelCall({
      modelCallId: cancelled.modelCall.id,
      reason: "user stopped",
    });
    const secondCancellation = await cancelledFixture.engine.cancelModelCall({
      modelCallId: cancelled.modelCall.id,
      reason: "user stopped",
    });
    expect(secondCancellation).toEqual(firstCancellation);
  });

  it("allows only fail or successful commit to win a race", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const prepared = await engine.prepareModelCall(root.branchId);
    const outcomes = await Promise.allSettled([
      engine.failModelCall({
        modelCallId: prepared.modelCall.id,
        error: { name: "Error", message: "late provider failure" },
      }),
      engine.commitModelOutput({
        modelCallId: prepared.modelCall.id,
        output: { content: "success" },
      }),
    ]);

    expect(
      outcomes.filter((outcome) => outcome.status === "fulfilled"),
    ).toHaveLength(1);
    const rejected = outcomes.find((outcome) => outcome.status === "rejected");
    expect(rejected?.status).toBe("rejected");
    if (rejected?.status !== "rejected") {
      throw new Error("expected one rejected race outcome");
    }
    expect(rejected.reason).toBeInstanceOf(StoreConflictError);
    const call = (await engine.getRunGraph(root.runId)).modelCalls[0];
    expect(["failed", "completed"]).toContain(call?.status);
  });
});
