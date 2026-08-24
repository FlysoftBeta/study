import { describe, expect, it } from "vitest";
import {
  ContextEditor,
  ContextEngine,
  ContextInvariantError,
  InMemoryContextStore,
  MonotonicIdGenerator,
  ToolProtocolError,
} from "../src/index.js";
import { TestClock } from "./helpers.js";

async function closedToolTransaction() {
  const store = new InMemoryContextStore();
  const ids = new MonotonicIdGenerator();
  const clock = new TestClock();
  const engine = new ContextEngine({ store, idGenerator: ids, clock });
  const conversation = await engine.createConversation({
    mode: "interactive",
    systemInstructions: ["Be precise."],
  });
  const turn = await engine.createTurn({
    conversationId: conversation.id,
    parentTurnId: null,
    userContent: "Use the tool.",
  });
  const { rootBranch } = await engine.startRun({ turnId: turn.id });
  const prepared = await engine.prepareModelCall(rootBranch.id);
  await engine.commitModelOutput({
    modelCallId: prepared.modelCall.id,
    output: {
      toolCalls: [
        {
          id: "call-1",
          name: "read",
          arguments: { path: "a.ts" },
          toolRevision: "1",
        },
      ],
    },
  });
  await engine.startTool(rootBranch.id, "call-1");
  const observation = await engine.recordToolObservation({
    toolName: "read",
    arguments: { path: "a.ts" },
    toolRevision: "1",
    content: "contents",
    resultKind: "success",
    provenance: {
      kind: "executed",
      toolName: "read",
      toolRevision: "1",
      executionId: "exec-1",
    },
  });
  const branch = await engine.commitToolObservation({
    branchId: rootBranch.id,
    callId: "call-1",
    observationId: observation.id,
  });
  const revision = await engine.getContextRevision(branch.contextRevisionId);
  const blocks = await Promise.all(
    revision.blockIds.map((id) => engine.getBlock(id)),
  );
  const call = blocks.find((block) => block.kind === "tool-call");
  const result = blocks.find((block) => block.kind === "tool-result");
  if (call === undefined || result === undefined) {
    throw new Error("expected a closed Tool transaction");
  }
  return {
    store,
    editor: new ContextEditor(store, ids, clock),
    engine,
    branch,
    revision,
    call,
    result,
  };
}

describe("Branch/Context coherence and atomic Tool compaction", () => {
  it("rejects compaction while the current Branch has pending Tool Calls without moving it", async () => {
    const store = new InMemoryContextStore();
    const ids = new MonotonicIdGenerator();
    const clock = new TestClock();
    const engine = new ContextEngine({ store, idGenerator: ids, clock });
    const conversation = await engine.createConversation({
      mode: "interactive",
      systemInstructions: ["Be precise."],
    });
    const turn = await engine.createTurn({
      conversationId: conversation.id,
      parentTurnId: null,
      userContent: "Use the tool.",
    });
    const { rootBranch } = await engine.startRun({ turnId: turn.id });
    const prepared = await engine.prepareModelCall(rootBranch.id);
    const committed = await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: {
        toolCalls: [
          {
            id: "pending-1",
            name: "read",
            arguments: {},
            toolRevision: "1",
          },
        ],
      },
    });
    const revision = await engine.getContextRevision(
      committed.branch.contextRevisionId,
    );
    const call = (
      await Promise.all(revision.blockIds.map((id) => engine.getBlock(id)))
    ).find((block) => block.kind === "tool-call");
    if (call === undefined) throw new Error("expected Tool Call");
    const before = await engine.getBranch(rootBranch.id);

    await expect(
      engine.compactBranch({
        branchId: rootBranch.id,
        range: { fromBlockId: call.id, throughBlockId: call.id },
        summary: { content: "must not compact pending protocol" },
      }),
    ).rejects.toBeInstanceOf(ContextInvariantError);

    expect(await engine.getBranch(rootBranch.id)).toEqual(before);
    expect(await engine.getContextRevision(revision.id)).toEqual(revision);
  });

  it.each([
    ["only the Tool Call", "call"],
    ["only the Tool Result", "result"],
  ] as const)(
    "rejects compaction of %s and rolls back",
    async (_label, side) => {
      const fixture = await closedToolTransaction();
      const target = side === "call" ? fixture.call : fixture.result;
      const before = await fixture.store.exportSnapshot();

      await expect(
        fixture.editor.compact({
          baseRevisionId: fixture.revision.id,
          range: { fromBlockId: target.id, throughBlockId: target.id },
          summary: { content: "split transaction" },
        }),
      ).rejects.toBeInstanceOf(ToolProtocolError);

      expect(await fixture.store.exportSnapshot()).toEqual(before);
      expect(await fixture.engine.getBranch(fixture.branch.id)).toEqual(
        fixture.branch,
      );
    },
  );

  it("allows compaction of a complete Tool Call/Result transaction", async () => {
    const fixture = await closedToolTransaction();
    const compacted = await fixture.editor.compact({
      baseRevisionId: fixture.revision.id,
      range: {
        fromBlockId: fixture.call.id,
        throughBlockId: fixture.result.id,
      },
      summary: { content: "Tool transaction completed." },
    });

    expect(compacted.operation).toMatchObject({
      kind: "compaction",
      removedBlockIds: [fixture.call.id, fixture.result.id],
    });
    expect(
      await fixture.engine.getContextRevision(fixture.revision.id),
    ).toEqual(fixture.revision);
    expect(await fixture.engine.getBranch(fixture.branch.id)).toEqual(
      fixture.branch,
    );
  });
});
