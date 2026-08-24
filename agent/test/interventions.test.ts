import { describe, expect, it } from "vitest";
import { startedRoot, testEngine } from "./helpers.js";

describe("Reminder and safe Steer behavior", () => {
  it("orders same-anchor Reminder deliveries by authority, time, and ID", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const developer = await engine.scheduleReminder({
      runId: root.runId,
      content: "Developer reminder",
      authority: "developer",
      trigger: { kind: "before-next-model-call" },
      placement: { kind: "slot", name: "after-system-instructions" },
      lifetime: { kind: "one-model-call" },
    });
    const system = await engine.scheduleReminder({
      runId: root.runId,
      content: "System reminder",
      authority: "system",
      trigger: { kind: "before-next-model-call" },
      placement: { kind: "slot", name: "after-system-instructions" },
      lifetime: { kind: "one-model-call" },
    });
    const prepared = await engine.prepareModelCall(root.branchId);
    expect(prepared.deliveredReminderIds).toEqual([system.id, developer.id]);
    expect(
      prepared.input.map((message) =>
        "content" in message ? message.content : "tool",
      ),
    ).toEqual([
      "Be precise.",
      "System reminder",
      "Developer reminder",
      "Analyze this file.",
    ]);
  });

  it("injects a one-call Reminder exactly once and retains sticky Reminders", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const oneCall = await engine.scheduleReminder({
      runId: root.runId,
      content: "Check citations.",
      authority: "system",
      trigger: { kind: "before-next-model-call" },
      placement: { kind: "slot", name: "after-system-instructions" },
      lifetime: { kind: "one-model-call" },
    });
    const prepared = await engine.prepareModelCall(root.branchId);
    expect(prepared.deliveredReminderIds).toEqual([oneCall.id]);
    expect(
      prepared.input.map((message) =>
        "content" in message ? message.content : "tool",
      ),
    ).toEqual(["Be precise.", "Check citations.", "Analyze this file."]);
    expect(prepared.modelCall.inputContextRevisionId).toBe(
      (await engine.getBranch(root.branchId)).contextRevisionId,
    );
    const committed = await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: { content: "Done." },
    });
    const afterOneCall = await engine.getMaterializedContext(
      committed.branch.contextRevisionId,
    );
    expect(
      afterOneCall.some(
        (message) =>
          "content" in message && message.content === "Check citations.",
      ),
    ).toBe(false);
    expect(await engine.getReminder(oneCall.id)).toMatchObject({
      status: "expired",
      deliveryCount: 1,
    });
    const auditedInput = await engine.getMaterializedContext(
      prepared.modelCall.inputContextRevisionId,
    );
    expect(
      auditedInput.some(
        (message) =>
          "content" in message && message.content === "Check citations.",
      ),
    ).toBe(true);

    const sticky = await engine.scheduleReminder({
      runId: root.runId,
      content: "Always preserve evidence.",
      authority: "developer",
      trigger: { kind: "before-next-model-call" },
      placement: { kind: "slot", name: "before-next-model-output" },
      lifetime: { kind: "sticky" },
    });
    const next = await engine.prepareModelCall(root.branchId);
    expect(next.deliveredReminderIds).toEqual([sticky.id]);
    const nextCommit = await engine.commitModelOutput({
      modelCallId: next.modelCall.id,
      output: { content: "Still following it." },
    });
    const stickyContext = await engine.getMaterializedContext(
      nextCommit.branch.contextRevisionId,
    );
    expect(
      stickyContext.some(
        (message) =>
          "content" in message &&
          message.content === "Always preserve evidence.",
      ),
    ).toBe(true);
    expect(await engine.getReminder(sticky.id)).toMatchObject({
      status: "active",
      deliveryCount: 1,
    });
  });

  it("queues during streaming, then applies a Steer exactly once at the output Safe Point", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const prepared = await engine.prepareModelCall(root.branchId);
    const contextDuringStreaming = (await engine.getBranch(root.branchId))
      .contextRevisionId;
    const steer = await engine.queueSteer({
      runId: root.runId,
      branchId: root.branchId,
      content: "Focus on security implications.",
    });
    expect((await engine.getBranch(root.branchId)).contextRevisionId).toBe(
      contextDuringStreaming,
    );
    expect(await engine.getSteer(steer.id)).toMatchObject({ status: "queued" });

    const committed = await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: { content: "Initial complete answer." },
    });
    const applied = await engine.getSteer(steer.id);
    expect(applied.status).toBe("applied");
    expect(applied.appliedAtSafePointId).not.toBeNull();
    const revision = await engine.getContextRevision(
      committed.branch.contextRevisionId,
    );
    const blocks = await Promise.all(
      revision.blockIds.map((id) => engine.getBlock(id)),
    );
    const steerBlocks = blocks.filter(
      (block) => block.kind === "steer" && block.steerId === steer.id,
    );
    expect(steerBlocks).toHaveLength(1);
    expect(steerBlocks[0]?.origin).toEqual({
      kind: "applied-steer",
      safePointId: applied.appliedAtSafePointId,
    });

    const preparedAgain = await engine.prepareModelCall(root.branchId);
    expect(
      preparedAgain.input.filter(
        (message) =>
          "content" in message &&
          typeof message.content === "string" &&
          message.content.includes("Focus on security implications."),
      ),
    ).toHaveLength(1);
  });

  it("closes unstarted Tool Calls with synthetic cancellation before applying a queued Steer", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const prepared = await engine.prepareModelCall(root.branchId);
    const steer = await engine.queueSteer({
      runId: root.runId,
      branchId: root.branchId,
      content: "Do not run tools; reason from current evidence.",
    });
    const committed = await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: {
        toolCalls: [
          {
            id: "danger-1",
            name: "danger",
            arguments: { target: "x" },
            toolRevision: "1",
          },
        ],
      },
    });
    expect((await engine.getSteer(steer.id)).status).toBe("applied");
    const revision = await engine.getContextRevision(
      committed.branch.contextRevisionId,
    );
    const blocks = await Promise.all(
      revision.blockIds.map((id) => engine.getBlock(id)),
    );
    const callIndex = blocks.findIndex((block) => block.kind === "tool-call");
    const resultIndex = blocks.findIndex(
      (block) => block.kind === "tool-result",
    );
    const steerIndex = blocks.findIndex((block) => block.kind === "steer");
    expect(callIndex).toBeGreaterThan(-1);
    expect(resultIndex).toBeGreaterThan(callIndex);
    expect(steerIndex).toBeGreaterThan(resultIndex);
    const result = blocks[resultIndex];
    expect(result?.kind).toBe("tool-result");
    if (result?.kind !== "tool-result") throw new Error("unreachable");
    expect(result.resultKind).toBe("cancelled");
    expect(
      (await engine.getObservation(result.observationId)).provenance.kind,
    ).toBe("synthetic");
  });

  it("waits for a running Tool Result before applying Steer", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const prepared = await engine.prepareModelCall(root.branchId);
    await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: {
        toolCalls: [
          {
            id: "slow-1",
            name: "slow",
            arguments: { query: "q" },
            toolRevision: "1",
          },
        ],
      },
    });
    await engine.startTool(root.branchId, "slow-1");
    const beforeSteer = (await engine.getBranch(root.branchId))
      .contextRevisionId;
    const steer = await engine.queueSteer({
      runId: root.runId,
      branchId: root.branchId,
      content: "Incorporate the result conservatively.",
    });
    expect(await engine.getSteer(steer.id)).toMatchObject({ status: "queued" });
    expect((await engine.getBranch(root.branchId)).contextRevisionId).toBe(
      beforeSteer,
    );
    const observation = await engine.recordToolObservation({
      toolName: "slow",
      arguments: { query: "q" },
      toolRevision: "1",
      content: { answer: 42 },
      resultKind: "success",
      provenance: {
        kind: "executed",
        toolName: "slow",
        toolRevision: "1",
        executionId: "slow-exec",
      },
    });
    const branch = await engine.commitToolObservation({
      branchId: root.branchId,
      callId: "slow-1",
      observationId: observation.id,
    });
    expect((await engine.getSteer(steer.id)).status).toBe("applied");
    const revision = await engine.getContextRevision(branch.contextRevisionId);
    const kinds = await Promise.all(
      revision.blockIds.map(async (id) => (await engine.getBlock(id)).kind),
    );
    expect(kinds.slice(-2)).toEqual(["tool-result", "steer"]);
  });

  it("recomputes remaining pending Calls after a sequential Tool Result", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const prepared = await engine.prepareModelCall(root.branchId);
    await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: {
        toolCalls: [
          {
            id: "multi-1",
            name: "lookup",
            arguments: { key: 1 },
            toolRevision: "1",
          },
          {
            id: "multi-2",
            name: "lookup",
            arguments: { key: 2 },
            toolRevision: "1",
          },
        ],
      },
    });
    await engine.startTool(root.branchId, "multi-1");
    const first = await engine.recordToolObservation({
      toolName: "lookup",
      arguments: { key: 1 },
      toolRevision: "1",
      content: "one",
      resultKind: "success",
      provenance: {
        kind: "executed",
        toolName: "lookup",
        toolRevision: "1",
        executionId: "multi-exec-1",
      },
    });
    const pending = await engine.commitToolObservation({
      branchId: root.branchId,
      callId: "multi-1",
      observationId: first.id,
    });
    expect(pending.state).toEqual({
      kind: "tool-pending",
      callIds: ["multi-2"],
    });
    expect((await engine.startTool(root.branchId, "multi-2")).state).toEqual({
      kind: "tool-running",
      callId: "multi-2",
    });
  });
});
