import { describe, expect, it } from "vitest";
import {
  ContextEngine,
  ContextInvariantError,
  InMemoryContextStore,
  InvalidRunStateTransitionError,
  MonotonicIdGenerator,
  StoreConflictError,
} from "../src/index.js";
import { startedRoot, TestClock, testEngine } from "./helpers.js";

describe("Execution Branch and Run termination", () => {
  it("completes a closed Branch separately from selection and completes its selected Run", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const prepared = await engine.prepareModelCall(root.branchId);
    await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: { content: "done" },
    });

    const completed = await engine.completeBranch(root.branchId);
    expect(completed.state.kind).toBe("completed");
    expect((await engine.getRunGraph(root.runId)).run.status).toBe("running");
    await engine.selectExecutionBranch({
      runId: root.runId,
      branchId: root.branchId,
    });
    expect(await engine.getRunGraph(root.runId)).toMatchObject({
      run: { status: "completed", selectedBranchId: root.branchId },
    });
    await expect(engine.prepareModelCall(root.branchId)).rejects.toBeInstanceOf(
      StoreConflictError,
    );
  });

  it("refuses to complete streaming, running-tool, or unresolved Branches", async () => {
    const streaming = testEngine();
    const streamingRoot = await startedRoot(streaming.engine);
    await streaming.engine.prepareModelCall(streamingRoot.branchId);
    await expect(
      streaming.engine.completeBranch(streamingRoot.branchId),
    ).rejects.toBeInstanceOf(InvalidRunStateTransitionError);

    const pending = testEngine();
    const pendingRoot = await startedRoot(pending.engine);
    const prepared = await pending.engine.prepareModelCall(
      pendingRoot.branchId,
    );
    await pending.engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: {
        toolCalls: [
          {
            id: "unfinished",
            name: "work",
            arguments: {},
            toolRevision: "1",
          },
        ],
      },
    });
    await expect(
      pending.engine.completeBranch(pendingRoot.branchId),
    ).rejects.toBeInstanceOf(ContextInvariantError);
    await pending.engine.startTool(pendingRoot.branchId, "unfinished");
    await expect(
      pending.engine.completeBranch(pendingRoot.branchId),
    ).rejects.toBeInstanceOf(InvalidRunStateTransitionError);
  });

  it("fails a closed Branch with a durable structured terminal error", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const failed = await engine.failBranch({
      branchId: root.branchId,
      error: { name: "ExecutionError", message: "cannot continue", code: "X" },
    });
    expect(failed.state).toEqual({
      kind: "failed",
      error: { name: "ExecutionError", message: "cannot continue", code: "X" },
    });
    await expect(engine.prepareModelCall(root.branchId)).rejects.toBeInstanceOf(
      InvalidRunStateTransitionError,
    );
  });

  it("cancels a Run, cancels an active Model Call, and prevents later execution", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const prepared = await engine.prepareModelCall(root.branchId);

    const cancelled = await engine.cancelRun({
      runId: root.runId,
      reason: "user cancelled",
    });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.cancellationReason).toBe("user cancelled");
    expect(typeof cancelled.completedAt).toBe("number");
    expect((await engine.getRunGraph(root.runId)).modelCalls).toContainEqual(
      expect.objectContaining({
        id: prepared.modelCall.id,
        status: "cancelled",
        cancellationReason: "user cancelled",
      }),
    );
    expect((await engine.getBranch(root.branchId)).state.kind).toBe(
      "ready-for-model",
    );
    await expect(engine.prepareModelCall(root.branchId)).rejects.toBeInstanceOf(
      StoreConflictError,
    );
    expect(
      await engine.cancelRun({
        runId: root.runId,
        reason: "user cancelled",
      }),
    ).toEqual(cancelled);
  });

  it("rejects selecting a pending Branch after Run completion and permits the same completed selection", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const prepared = await engine.prepareModelCall(root.branchId);
    await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: {
        toolCalls: [
          {
            id: "selection-call",
            name: "lookup",
            arguments: { key: "x" },
            toolRevision: "1",
          },
        ],
      },
    });
    const observation = await engine.recordToolObservation({
      toolName: "lookup",
      arguments: { key: "x" },
      toolRevision: "1",
      content: "result",
      resultKind: "success",
      provenance: {
        kind: "executed",
        toolName: "lookup",
        toolRevision: "1",
        executionId: "selection-execution",
      },
    });
    const completedBranch = await engine.branchWithToolObservation({
      sourceBranchId: root.branchId,
      callId: "selection-call",
      observationId: observation.id,
    });
    await engine.completeBranch(completedBranch.id);
    await engine.selectExecutionBranch({
      runId: root.runId,
      branchId: completedBranch.id,
    });

    await expect(
      engine.selectExecutionBranch({
        runId: root.runId,
        branchId: root.branchId,
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      engine.selectExecutionBranch({
        runId: root.runId,
        branchId: completedBranch.id,
      }),
    ).resolves.toBeUndefined();
    expect((await engine.getRunGraph(root.runId)).run).toMatchObject({
      status: "completed",
      selectedBranchId: completedBranch.id,
    });
  });

  it("selecting a failed Branch fails an active Run", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    await engine.failBranch({
      branchId: root.branchId,
      error: { name: "ExecutionError", message: "branch failed" },
    });

    await engine.selectExecutionBranch({
      runId: root.runId,
      branchId: root.branchId,
    });
    expect((await engine.getRunGraph(root.runId)).run).toMatchObject({
      status: "failed",
      selectedBranchId: root.branchId,
    });
  });

  it("terminalizes a Run when its already-selected Branch completes or fails", async () => {
    const completedFixture = testEngine();
    const completedRoot = await startedRoot(completedFixture.engine);
    await completedFixture.engine.selectExecutionBranch({
      runId: completedRoot.runId,
      branchId: completedRoot.branchId,
    });
    const prepared = await completedFixture.engine.prepareModelCall(
      completedRoot.branchId,
    );
    await completedFixture.engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: { content: "closed" },
    });
    await completedFixture.engine.completeBranch(completedRoot.branchId);
    expect(
      (await completedFixture.engine.getRunGraph(completedRoot.runId)).run
        .status,
    ).toBe("completed");

    const failedFixture = testEngine();
    const failedRoot = await startedRoot(failedFixture.engine);
    await failedFixture.engine.selectExecutionBranch({
      runId: failedRoot.runId,
      branchId: failedRoot.branchId,
    });
    await failedFixture.engine.failBranch({
      branchId: failedRoot.branchId,
      error: { name: "ExecutionError", message: "selected failure" },
    });
    expect(
      (await failedFixture.engine.getRunGraph(failedRoot.runId)).run.status,
    ).toBe("failed");
  });

  it("does not allow a cancelled Run to change its selected Branch", async () => {
    const { engine, store } = (() => {
      const store = new InMemoryContextStore();
      return {
        store,
        engine: new ContextEngine({
          store,
          idGenerator: new MonotonicIdGenerator(),
          clock: new TestClock(),
        }),
      };
    })();
    const root = await startedRoot(engine);
    const sibling = {
      ...(await engine.getBranch(root.branchId)),
      id: "manual-sibling",
      parentBranchId: root.branchId,
      forkReason: "manual" as const,
    };
    await store.transaction(async (tx) => tx.insertBranch(sibling));
    await engine.selectExecutionBranch({
      runId: root.runId,
      branchId: root.branchId,
    });
    await engine.cancelRun({ runId: root.runId, reason: "stop run" });

    await expect(
      engine.selectExecutionBranch({
        runId: root.runId,
        branchId: sibling.id,
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
  });
});
