import { describe, expect, it } from "vitest";
import { startedRoot, testEngine } from "./helpers.js";

describe("exact Provider continuation association", () => {
  it("reuses continuation only when the Branch cursor is the completed output Revision", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const first = await engine.prepareModelCall(root.branchId);
    const committed = await engine.commitModelOutput({
      modelCallId: first.modelCall.id,
      output: { content: "first", continuation: { token: "exact" } },
    });
    expect(committed.branch.contextRevisionId).toBe(
      committed.outputContextRevision.id,
    );

    const next = await engine.prepareModelCall(root.branchId);
    expect(next.providerContinuation).toEqual({ token: "exact" });
  });

  it("does not reuse continuation after Compaction", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const first = await engine.prepareModelCall(root.branchId);
    const committed = await engine.commitModelOutput({
      modelCallId: first.modelCall.id,
      output: { content: "first", continuation: { token: "stale" } },
    });
    const revision = await engine.getContextRevision(
      committed.branch.contextRevisionId,
    );
    const blocks = await Promise.all(
      revision.blockIds.map((id) => engine.getBlock(id)),
    );
    const user = blocks.find((block) => block.kind === "user-message");
    const assistant = blocks.find(
      (block) => block.kind === "assistant-message",
    );
    if (user === undefined || assistant === undefined) {
      throw new Error("expected compactable history");
    }
    await engine.compactBranch({
      branchId: root.branchId,
      range: { fromBlockId: user.id, throughBlockId: assistant.id },
      summary: { content: "summary" },
    });

    expect(
      (await engine.prepareModelCall(root.branchId)).providerContinuation,
    ).toBeNull();
  });

  it("does not reuse continuation after one-call Reminder expiry", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    await engine.scheduleReminder({
      runId: root.runId,
      content: "one call",
      authority: "system",
      trigger: { kind: "before-next-model-call" },
      placement: { kind: "tail" },
      lifetime: { kind: "one-model-call" },
    });
    const first = await engine.prepareModelCall(root.branchId);
    await engine.commitModelOutput({
      modelCallId: first.modelCall.id,
      output: { content: "first", continuation: { token: "expired" } },
    });

    expect(
      (await engine.prepareModelCall(root.branchId)).providerContinuation,
    ).toBeNull();
  });

  it("does not reuse continuation after an applied Steer", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const first = await engine.prepareModelCall(root.branchId);
    await engine.queueSteer({
      runId: root.runId,
      branchId: root.branchId,
      content: "change direction",
    });
    await engine.commitModelOutput({
      modelCallId: first.modelCall.id,
      output: { content: "first", continuation: { token: "steered" } },
    });

    expect(
      (await engine.prepareModelCall(root.branchId)).providerContinuation,
    ).toBeNull();
  });

  it("does not reuse continuation after Tool Result binding", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const first = await engine.prepareModelCall(root.branchId);
    await engine.commitModelOutput({
      modelCallId: first.modelCall.id,
      output: {
        continuation: { token: "before-tool" },
        toolCalls: [
          {
            id: "tool-1",
            name: "lookup",
            arguments: { key: "x" },
            toolRevision: "1",
          },
        ],
      },
    });
    await engine.startTool(root.branchId, "tool-1");
    const observation = await engine.recordToolObservation({
      toolName: "lookup",
      arguments: { key: "x" },
      toolRevision: "1",
      content: "value",
      resultKind: "success",
      provenance: {
        kind: "executed",
        toolName: "lookup",
        toolRevision: "1",
        executionId: "lookup-1",
      },
    });
    await engine.commitToolObservation({
      branchId: root.branchId,
      callId: "tool-1",
      observationId: observation.id,
    });

    expect(
      (await engine.prepareModelCall(root.branchId)).providerContinuation,
    ).toBeNull();
  });

  it("reconstructs an old idempotent commit from that call's exact Revision and Safe Point", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const first = await engine.prepareModelCall(root.branchId);
    const firstOutput = { content: "first", continuation: { token: "one" } };
    const firstCommit = await engine.commitModelOutput({
      modelCallId: first.modelCall.id,
      output: firstOutput,
    });
    const second = await engine.prepareModelCall(root.branchId);
    await engine.commitModelOutput({
      modelCallId: second.modelCall.id,
      output: { content: "second", continuation: { token: "two" } },
    });

    const retried = await engine.commitModelOutput({
      modelCallId: first.modelCall.id,
      output: firstOutput,
    });
    expect(retried.outputContextRevision.id).toBe(
      firstCommit.outputContextRevision.id,
    );
    expect(retried.safePoint.id).toBe(firstCommit.safePoint.id);
    expect(retried.branch.contextRevisionId).toBe(
      (await engine.getBranch(root.branchId)).contextRevisionId,
    );
  });
});
