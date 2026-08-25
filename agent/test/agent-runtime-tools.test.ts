import { describe, expect, it } from "vitest";
import {
  AgentRuntime,
  requestFingerprint,
  ToolRegistrationConflictError,
  ToolRegistry,
  UnsupportedToolRetryModeError,
  type ContextBlock,
  type ToolDefinition,
} from "../src/index.js";
import { startedRoot, testEngine } from "./helpers.js";

async function currentBlocks(
  engine: ReturnType<typeof testEngine>["engine"],
  branchId: string,
): Promise<readonly ContextBlock[]> {
  const branch = await engine.getBranch(branchId);
  const revision = await engine.getContextRevision(branch.contextRevisionId);
  return Promise.all(revision.blockIds.map((id) => engine.getBlock(id)));
}

describe("AgentRuntime Tool loop", () => {
  it("binds one successful Tool Result and gives it to the next Model Call", async () => {
    const { engine, provider } = testEngine([
      {
        toolCalls: [
          {
            id: "lookup-1",
            name: "lookup",
            arguments: { key: "answer" },
            toolRevision: "1",
            environmentIdentity: "test-env",
          },
        ],
      },
      { content: "The answer is 42." },
    ]);
    const root = await startedRoot(engine);
    const invocations: Array<{
      readonly key: string;
      readonly callId: string;
    }> = [];
    const registry = new ToolRegistry();
    registry.register({
      name: "lookup",
      revision: "1",
      retryMode: "read-only",
      async execute(input) {
        invocations.push({ key: input.idempotencyKey, callId: input.callId });
        return { kind: "success", content: { value: 42 } };
      },
    });
    const result = await new AgentRuntime({
      contextEngine: engine,
      tools: registry,
    }).runBranch({ branchId: root.branchId });

    expect(result).toMatchObject({
      status: "completed",
      modelCalls: 2,
      toolCalls: 1,
    });
    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.key).toContain(root.runId);
    expect(invocations[0]?.key).toContain(root.branchId);
    expect(invocations[0]?.key).toContain("lookup-1");
    expect(provider.calls[1]?.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
    ]);
    const blocks = await currentBlocks(engine, root.branchId);
    const callIndex = blocks.findIndex(
      (block) => block.kind === "tool-call" && block.callId === "lookup-1",
    );
    const resultIndex = blocks.findIndex(
      (block) => block.kind === "tool-result" && block.callId === "lookup-1",
    );
    expect(resultIndex).toBeGreaterThan(callIndex);
    const resultBlock = blocks[resultIndex];
    if (resultBlock?.kind !== "tool-result") {
      throw new Error("expected Tool Result");
    }
    const observation = await engine.getObservation(resultBlock.observationId);
    expect(observation).toMatchObject({
      resultKind: "success",
      content: { value: 42 },
      provenance: { kind: "executed" },
    });
    expect(observation.requestFingerprint).toBe(
      requestFingerprint({
        toolName: "lookup",
        arguments: { key: "answer" },
        toolRevision: "1",
        environmentIdentity: "test-env",
      }),
    );
  });

  it("executes multiple Tool Calls sequentially and preserves Call/Result order", async () => {
    const { engine, provider } = testEngine([
      {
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
      { content: "Both results received." },
    ]);
    const root = await startedRoot(engine);
    const executionOrder: string[] = [];
    const registry = new ToolRegistry();
    registry.register({
      name: "lookup",
      revision: "1",
      retryMode: "idempotent",
      async execute(input) {
        executionOrder.push(input.callId);
        return { kind: "success", content: input.arguments };
      },
    });

    const result = await new AgentRuntime({
      contextEngine: engine,
      tools: registry,
    }).runBranch({ branchId: root.branchId });

    expect(result).toMatchObject({
      status: "completed",
      modelCalls: 2,
      toolCalls: 2,
    });
    expect(executionOrder).toEqual(["multi-1", "multi-2"]);
    expect(
      provider.calls[1]?.messages.map((message) =>
        "toolCall" in message
          ? `call:${message.toolCall.id}`
          : message.role === "tool"
            ? `result:${message.callId}`
            : message.role,
      ),
    ).toEqual([
      "system",
      "user",
      "call:multi-1",
      "call:multi-2",
      "result:multi-1",
      "result:multi-2",
    ]);
    const protocol = (await currentBlocks(engine, root.branchId))
      .filter(
        (block) => block.kind === "tool-call" || block.kind === "tool-result",
      )
      .map((block) => `${block.kind}:${block.callId}`);
    expect(protocol).toEqual([
      "tool-call:multi-1",
      "tool-call:multi-2",
      "tool-result:multi-1",
      "tool-result:multi-2",
    ]);
  });

  it("submits a synthetic error for an unavailable exact Tool revision and continues", async () => {
    const { engine, provider } = testEngine([
      {
        toolCalls: [
          {
            id: "missing-1",
            name: "lookup",
            arguments: {},
            toolRevision: "1",
          },
        ],
      },
      { content: "I can continue without it." },
    ]);
    const root = await startedRoot(engine);
    let executed = 0;
    const registry = new ToolRegistry();
    registry.register({
      name: "lookup",
      revision: "2",
      retryMode: "read-only",
      async execute() {
        executed += 1;
        return { kind: "success", content: "wrong revision" };
      },
    });

    const result = await new AgentRuntime({
      contextEngine: engine,
      tools: registry,
    }).runBranch({ branchId: root.branchId });

    expect(result.status).toBe("completed");
    expect(executed).toBe(0);
    const toolMessage = provider.calls[1]?.messages.find(
      (message) => message.role === "tool",
    );
    expect(toolMessage).toMatchObject({
      role: "tool",
      callId: "missing-1",
      resultKind: "error",
      content: {
        name: "ToolUnavailableError",
        code: "TOOL_UNAVAILABLE",
      },
    });
    if (toolMessage?.role !== "tool") throw new Error("expected Tool message");
    const block = (await currentBlocks(engine, root.branchId)).find(
      (candidate) =>
        candidate.kind === "tool-result" && candidate.callId === "missing-1",
    );
    if (block?.kind !== "tool-result") throw new Error("expected Tool Result");
    expect(
      (await engine.getObservation(block.observationId)).provenance,
    ).toEqual({
      kind: "synthetic",
      reason: "exact Tool name/revision is unavailable",
    });
  });

  it("serializes a thrown Tool exception, closes the Call, and continues", async () => {
    const { engine, provider } = testEngine([
      {
        toolCalls: [
          {
            id: "throw-1",
            name: "unstable",
            arguments: { query: "x" },
            toolRevision: "1",
          },
        ],
      },
      { content: "Handled the failure." },
    ]);
    const root = await startedRoot(engine);
    const registry = new ToolRegistry();
    registry.register({
      name: "unstable",
      revision: "1",
      retryMode: "idempotent",
      async execute() {
        const error = new Error("service unavailable") as Error & {
          code: string;
          extra: unknown;
        };
        error.code = "UPSTREAM_DOWN";
        error.extra = { mustNotPersist: true };
        throw error;
      },
    });

    await expect(
      new AgentRuntime({ contextEngine: engine, tools: registry }).runBranch({
        branchId: root.branchId,
      }),
    ).resolves.toMatchObject({ status: "completed", toolCalls: 1 });

    expect((await engine.getBranch(root.branchId)).state.kind).toBe(
      "completed",
    );
    const message = provider.calls[1]?.messages.find(
      (candidate) => candidate.role === "tool",
    );
    expect(message).toMatchObject({
      resultKind: "error",
      content: {
        name: "Error",
        message: "service unavailable",
        code: "UPSTREAM_DOWN",
      },
    });
    if (message?.role !== "tool") throw new Error("expected Tool message");
    expect(Object.keys(message.content as object).sort()).toEqual([
      "code",
      "message",
      "name",
    ]);
  });

  it("uses exact Registry identities and rejects duplicate registration", () => {
    const tool: ToolDefinition = {
      name: "lookup",
      revision: "1",
      retryMode: "read-only",
      async execute() {
        return { kind: "success", content: null };
      },
    };
    const registry = new ToolRegistry();
    registry.register(tool);

    expect(registry.resolve("lookup", "1")).toBe(tool);
    expect(registry.resolve("lookup", "2")).toBeUndefined();
    expect(registry.list()).toEqual([
      { name: "lookup", revision: "1", retryMode: "read-only" },
    ]);
    expect(() => registry.register(tool)).toThrow(
      ToolRegistrationConflictError,
    );
    expect(() =>
      registry.register({
        ...tool,
        name: "unsafe",
        retryMode: "unsafe-side-effect",
      } as unknown as ToolDefinition),
    ).toThrow(UnsupportedToolRetryModeError);
  });
});
