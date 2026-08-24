import { describe, expect, it } from "vitest";
import {
  ContextInvariantError,
  ObservationMismatchError,
  ToolProtocolError,
  type ContextBlock,
} from "../src/index.js";
import { startedRoot, testEngine } from "./helpers.js";

describe("ContextEngine vertical flows", () => {
  it("runs a normal Turn and inherits only the explicitly selected result", async () => {
    const { engine, provider } = testEngine([
      { content: "Analysis complete." },
    ]);
    const root = await startedRoot(engine);

    const committed = await engine.runModelCall(root.branchId);
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]?.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
    ]);
    expect(
      provider.calls[0]?.messages.map(
        (message) => "content" in message && message.content,
      ),
    ).toEqual(["Be precise.", "Analyze this file."]);

    await engine.selectExecutionBranch({
      runId: root.runId,
      branchId: committed.branch.id,
    });
    await engine.selectRun({ turnId: root.turnId, runId: root.runId });
    const childTurn = await engine.createTurn({
      conversationId: root.conversationId,
      parentTurnId: root.turnId,
      userContent: "Now explain the conclusion.",
    });
    const child = await engine.startRun({ turnId: childTurn.id });
    const messages = await engine.getMaterializedContext(
      child.rootBranch.contextRevisionId,
    );
    expect(
      messages.map((message) =>
        "content" in message ? message.content : "tool-call",
      ),
    ).toEqual([
      "Be precise.",
      "Analyze this file.",
      "Analysis complete.",
      "Now explain the conclusion.",
    ]);
    expect((await engine.getTurn(root.turnId)).parentTurnId).toBeNull();
  });

  it("forks multiple compatible Tool Observations without contaminating the source prefix", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const prepared = await engine.prepareModelCall(root.branchId);
    await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: {
        toolCalls: [
          {
            id: "load-1",
            name: "load",
            arguments: { path: "a.ts", options: { raw: true } },
            toolRevision: "v1",
          },
        ],
      },
    });
    const sourceBefore = await engine.getBranch(root.branchId);
    const garbage = await engine.recordToolObservation({
      toolName: "load",
      arguments: { options: { raw: true }, path: "a.ts" },
      toolRevision: "v1",
      content: "garbage",
      resultKind: "success",
      provenance: {
        kind: "executed",
        toolName: "load",
        toolRevision: "v1",
        executionId: "exec-a",
      },
    });
    const useful = await engine.recordToolObservation({
      toolName: "load",
      arguments: { path: "a.ts", options: { raw: true } },
      toolRevision: "v1",
      content: "useful source",
      resultKind: "success",
      provenance: {
        kind: "replayed",
        sourceRunId: root.runId,
        sourceCallId: "load-1",
      },
    });
    const incompatible = await engine.recordToolObservation({
      toolName: "load",
      arguments: { path: "different.ts" },
      toolRevision: "v1",
      content: "wrong",
      resultKind: "success",
      provenance: {
        kind: "executed",
        toolName: "load",
        toolRevision: "v1",
        executionId: "exec-x",
      },
    });

    await expect(
      engine.branchWithToolObservation({
        sourceBranchId: root.branchId,
        callId: "load-1",
        observationId: incompatible.id,
      }),
    ).rejects.toBeInstanceOf(ObservationMismatchError);

    const branchA = await engine.branchWithToolObservation({
      sourceBranchId: root.branchId,
      callId: "load-1",
      observationId: garbage.id,
    });
    const branchB = await engine.branchWithToolObservation({
      sourceBranchId: root.branchId,
      callId: "load-1",
      observationId: useful.id,
    });
    expect(branchA.parentBranchId).toBe(root.branchId);
    expect(branchB.parentBranchId).toBe(root.branchId);
    expect((await engine.getBranch(root.branchId)).contextRevisionId).toBe(
      sourceBefore.contextRevisionId,
    );

    const inputA = await engine.prepareModelCall(branchA.id);
    await engine.commitModelOutput({
      modelCallId: inputA.modelCall.id,
      output: { content: "Invalid result; discard it." },
    });
    const inputB = await engine.prepareModelCall(branchB.id);
    await engine.commitModelOutput({
      modelCallId: inputB.modelCall.id,
      output: { content: "The analysis can continue." },
    });
    expect(inputA.modelCall.inputContextRevisionId).not.toBe(
      inputB.modelCall.inputContextRevisionId,
    );

    for (const branch of [branchA, branchB]) {
      const revision = await engine.getContextRevision(
        branch.contextRevisionId,
      );
      const blocks = await Promise.all(
        revision.blockIds.map((id) => engine.getBlock(id)),
      );
      expect(
        blocks.filter((block) => block.kind === "tool-result"),
      ).toHaveLength(1);
    }
    await engine.selectExecutionBranch({
      runId: root.runId,
      branchId: branchB.id,
    });
    const graph = await engine.getRunGraph(root.runId);
    expect(graph.run.selectedBranchId).toBe(branchB.id);
    expect(graph.branches.some((branch) => branch.id === branchA.id)).toBe(
      true,
    );
  });

  it("compacts a legal history while retaining exact provenance and rejecting unsafe ranges", async () => {
    const { engine } = testEngine();
    const root = await startedRoot(engine);
    const prepared = await engine.prepareModelCall(root.branchId);
    await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: {
        toolCalls: [
          {
            id: "read-1",
            name: "read",
            arguments: { file: "x" },
            toolRevision: "1",
          },
        ],
      },
    });
    const observation = await engine.recordToolObservation({
      toolName: "read",
      arguments: { file: "x" },
      toolRevision: "1",
      content: "contents",
      resultKind: "success",
      provenance: {
        kind: "executed",
        toolName: "read",
        toolRevision: "1",
        executionId: "read-exec",
      },
    });
    const explored = await engine.branchWithToolObservation({
      sourceBranchId: root.branchId,
      callId: "read-1",
      observationId: observation.id,
    });
    const continuation = await engine.prepareModelCall(explored.id);
    const committed = await engine.commitModelOutput({
      modelCallId: continuation.modelCall.id,
      output: { content: "I found the answer." },
    });
    const original = await engine.getContextRevision(
      committed.branch.contextRevisionId,
    );
    const originalBlocks = await Promise.all(
      original.blockIds.map((id) => engine.getBlock(id)),
    );
    const system = originalBlocks.find(
      (block) => block.kind === "system-instruction",
    ) as ContextBlock;
    const firstUser = originalBlocks.find(
      (block) => block.kind === "user-message",
    ) as ContextBlock;
    const lastAssistant = [...originalBlocks]
      .reverse()
      .find((block) => block.kind === "assistant-message") as ContextBlock;
    const turnBefore = await engine.getTurn(root.turnId);

    const compactResult = await engine.compactBranch({
      branchId: explored.id,
      range: { fromBlockId: firstUser.id, throughBlockId: lastAssistant.id },
      summary: {
        content: "User requested analysis; the file produced a useful answer.",
      },
    });
    const compacted = compactResult.compactionRevision;
    expect(compacted.parentRevisionId).toBe(original.id);
    expect(compacted.operation.kind).toBe("compaction");
    if (compacted.operation.kind !== "compaction")
      throw new Error("unreachable");
    expect(compacted.operation.removedBlockIds).toEqual(
      original.blockIds.slice(
        original.blockIds.indexOf(firstUser.id),
        original.blockIds.indexOf(lastAssistant.id) + 1,
      ),
    );
    const summary = await engine.getBlock(compacted.operation.summaryBlockId);
    expect(summary.kind).toBe("historical-summary");
    if (summary.kind !== "historical-summary") throw new Error("unreachable");
    expect(summary.coveredBlockIds).toEqual(
      compacted.operation.removedBlockIds,
    );
    expect((await engine.getContextRevision(original.id)).blockIds).toEqual(
      original.blockIds,
    );
    expect(await engine.getTurn(root.turnId)).toEqual(turnBefore);

    await expect(
      engine.compactBranch({
        branchId: root.branchId,
        range: { fromBlockId: system.id, throughBlockId: firstUser.id },
        summary: { content: "unsafe" },
      }),
    ).rejects.toBeInstanceOf(ContextInvariantError);

    const second = await engine.branchWithToolObservation({
      sourceBranchId: root.branchId,
      callId: "read-1",
      observationId: observation.id,
    });
    const secondRevision = await engine.getContextRevision(
      second.contextRevisionId,
    );
    const secondBlocks = await Promise.all(
      secondRevision.blockIds.map((id) => engine.getBlock(id)),
    );
    const callBlock = secondBlocks.find((block) => block.kind === "tool-call");
    expect(callBlock).toBeDefined();
    if (callBlock === undefined) throw new Error("expected Tool Call Block");
    await expect(
      engine.compactBranch({
        branchId: second.id,
        range: { fromBlockId: callBlock.id, throughBlockId: callBlock.id },
        summary: { content: "would orphan result" },
      }),
    ).rejects.toBeInstanceOf(ToolProtocolError);
  });
});
