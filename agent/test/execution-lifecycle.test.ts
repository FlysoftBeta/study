import { describe, expect, it } from "vitest";
import {
  ContextInvariantError,
  InvalidRunStateTransitionError,
  StoreConflictError,
} from "../src/index.js";
import { startedRoot, testEngine } from "./helpers.js";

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
    expect(typeof cancelled.completedAt).toBe("number");
    expect((await engine.getRunGraph(root.runId)).modelCalls).toContainEqual(
      expect.objectContaining({
        id: prepared.modelCall.id,
        status: "cancelled",
      }),
    );
    expect((await engine.getBranch(root.branchId)).state.kind).toBe(
      "ready-for-model",
    );
    await expect(engine.prepareModelCall(root.branchId)).rejects.toBeInstanceOf(
      StoreConflictError,
    );
    expect(
      await engine.cancelRun({ runId: root.runId, reason: "again" }),
    ).toEqual(cancelled);
  });
});
