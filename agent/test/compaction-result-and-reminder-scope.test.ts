import { describe, expect, it } from "vitest";
import { startedRoot, testEngine } from "./helpers.js";

describe("Compaction result and current Reminder scope", () => {
  it("distinguishes the Compaction Revision from the final reminder-injected cursor", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const prepared = await engine.prepareModelCall(root.branchId);
    const committed = await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: { content: "long history" },
    });
    const reminder = await engine.scheduleReminder({
      runId: root.runId,
      content: "refresh policy after compaction",
      authority: "developer",
      trigger: { kind: "after-compaction" },
      placement: { kind: "tail" },
      lifetime: { kind: "sticky" },
    });
    const base = await engine.getContextRevision(
      committed.branch.contextRevisionId,
    );
    const blocks = await Promise.all(
      base.blockIds.map((id) => engine.getBlock(id)),
    );
    const user = blocks.find((block) => block.kind === "user-message");
    const assistant = blocks.find(
      (block) => block.kind === "assistant-message",
    );
    if (user === undefined || assistant === undefined) {
      throw new Error("expected compactable history");
    }

    const result = await engine.compactBranch({
      branchId: root.branchId,
      range: { fromBlockId: user.id, throughBlockId: assistant.id },
      summary: { content: "summary" },
    });
    expect(result.compactionRevision.operation.kind).toBe("compaction");
    expect(result.compactionRevision.id).not.toBe(result.currentRevision.id);
    expect(result.branch.contextRevisionId).toBe(result.currentRevision.id);
    expect(result.deliveredReminderIds).toEqual([reminder.id]);
    const compactionBlocks = await Promise.all(
      result.compactionRevision.blockIds.map((id) => engine.getBlock(id)),
    );
    const currentBlocks = await Promise.all(
      result.currentRevision.blockIds.map((id) => engine.getBlock(id)),
    );
    expect(compactionBlocks.some((block) => block.kind === "reminder")).toBe(
      false,
    );
    expect(
      currentBlocks.some(
        (block) =>
          block.kind === "reminder" && block.reminderId === reminder.id,
      ),
    ).toBe(true);
  });

  it("lets the first matching Branch consume a Run-level Reminder without injecting an existing sibling", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const prepared = await engine.prepareModelCall(root.branchId);
    await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: {
        toolCalls: [
          {
            id: "scope-call",
            name: "lookup",
            arguments: {},
            toolRevision: "1",
          },
        ],
      },
    });
    const observations = await Promise.all(
      ["a", "b"].map((content) =>
        engine.recordToolObservation({
          toolName: "lookup",
          arguments: {},
          toolRevision: "1",
          content,
          resultKind: "success",
          provenance: {
            kind: "executed",
            toolName: "lookup",
            toolRevision: "1",
            executionId: `exec-${content}`,
          },
        }),
      ),
    );
    const reminder = await engine.scheduleReminder({
      runId: root.runId,
      content: "first matching branch only",
      authority: "system",
      trigger: { kind: "after-tool-result" },
      placement: { kind: "tail" },
      lifetime: { kind: "sticky" },
    });

    const first = await engine.branchWithToolObservation({
      sourceBranchId: root.branchId,
      callId: "scope-call",
      observationId: observations[0]?.id ?? "missing",
    });
    const second = await engine.branchWithToolObservation({
      sourceBranchId: root.branchId,
      callId: "scope-call",
      observationId: observations[1]?.id ?? "missing",
    });
    const containsReminder = async (revisionId: string): Promise<boolean> => {
      const revision = await engine.getContextRevision(revisionId);
      const blocks = await Promise.all(
        revision.blockIds.map((id) => engine.getBlock(id)),
      );
      return blocks.some(
        (block) =>
          block.kind === "reminder" && block.reminderId === reminder.id,
      );
    };
    expect(await containsReminder(first.contextRevisionId)).toBe(true);
    expect(await containsReminder(second.contextRevisionId)).toBe(false);
    expect(await engine.getReminder(reminder.id)).toMatchObject({
      status: "active",
      deliveryCount: 1,
    });
  });
});
