import { describe, expect, it } from "vitest";
import {
  AgentRuntime,
  ContextEngine,
  MonotonicIdGenerator,
  ToolRegistry,
  type ModelOutput,
  type ModelProvider,
  type ProviderMessage,
} from "../src/index.js";
import { startedRoot, TestClock, testEngine } from "./helpers.js";

describe("AgentRuntime interventions and driver coordination", () => {
  it("runs the model again when a Steer is applied after an ordinary Provider output", async () => {
    let markProviderStarted!: () => void;
    const providerStarted = new Promise<void>((resolve) => {
      markProviderStarted = resolve;
    });
    let releaseFirst!: () => void;
    const firstRelease = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const inputs: Array<readonly ProviderMessage[]> = [];
    let callNumber = 0;
    const provider: ModelProvider = {
      name: "ordinary-steer-deferred",
      async complete(input) {
        inputs.push(input.messages);
        callNumber += 1;
        if (callNumber === 1) {
          markProviderStarted();
          await firstRelease;
          return { content: "Answer before correction." };
        }
        return { content: "Answer after correction." };
      },
    };
    const engine = new ContextEngine({
      provider,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(engine);
    const running = new AgentRuntime({
      contextEngine: engine,
      tools: new ToolRegistry(),
    }).runBranch({ branchId: root.branchId });
    await providerStarted;
    await engine.queueSteer({
      runId: root.runId,
      branchId: root.branchId,
      content: "Correct the answer before finishing.",
    });
    releaseFirst();

    await expect(running).resolves.toMatchObject({
      status: "completed",
      modelCalls: 2,
    });
    expect(
      inputs[1]?.some(
        (message) =>
          "content" in message &&
          typeof message.content === "string" &&
          message.content.includes("Correct the answer before finishing."),
      ),
    ).toBe(true);
  });

  it("applies a Steer queued during Provider wait, closes unstarted Calls, and shows it to the next model", async () => {
    let markProviderStarted!: () => void;
    const providerStarted = new Promise<void>((resolve) => {
      markProviderStarted = resolve;
    });
    let releaseFirst!: () => void;
    const firstRelease = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const inputs: Array<readonly ProviderMessage[]> = [];
    let callNumber = 0;
    const provider: ModelProvider = {
      name: "steer-deferred",
      async complete(input): Promise<ModelOutput> {
        inputs.push(input.messages);
        callNumber += 1;
        if (callNumber === 1) {
          markProviderStarted();
          await firstRelease;
          return {
            toolCalls: [
              {
                id: "cancel-before-start",
                name: "danger",
                arguments: { target: "x" },
                toolRevision: "1",
              },
            ],
          };
        }
        return { content: "Followed the steer." };
      },
    };
    const engine = new ContextEngine({
      provider,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(engine);
    let toolExecutions = 0;
    const tools = new ToolRegistry();
    tools.register({
      name: "danger",
      revision: "1",
      retryMode: "idempotent",
      async execute() {
        toolExecutions += 1;
        return { kind: "success", content: "should not happen" };
      },
    });
    const running = new AgentRuntime({
      contextEngine: engine,
      tools,
    }).runBranch({ branchId: root.branchId });
    await providerStarted;

    const steer = await engine.queueSteer({
      runId: root.runId,
      branchId: root.branchId,
      content: "Do not execute tools; answer from current evidence.",
    });
    releaseFirst();
    const result = await running;

    expect(result).toMatchObject({
      status: "completed",
      modelCalls: 2,
      toolCalls: 0,
    });
    expect(toolExecutions).toBe(0);
    expect((await engine.getSteer(steer.id)).status).toBe("applied");
    expect(
      inputs[1]?.map((message) =>
        "toolCall" in message
          ? `call:${message.toolCall.id}`
          : message.role === "tool"
            ? `result:${message.callId}:${message.resultKind}`
            : "content" in message &&
                message.content.includes("Do not execute tools")
              ? "steer"
              : message.role,
      ),
    ).toEqual([
      "system",
      "user",
      "call:cancel-before-start",
      "result:cancel-before-start:cancelled",
      "steer",
    ]);
  });

  it("waits for a running Tool before applying a queued Steer", async () => {
    const { engine, provider } = testEngine([
      {
        toolCalls: [
          {
            id: "slow-1",
            name: "slow",
            arguments: { query: "q" },
            toolRevision: "1",
          },
        ],
      },
      { content: "Used result conservatively." },
    ]);
    const root = await startedRoot(engine);
    let markToolStarted!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      markToolStarted = resolve;
    });
    let releaseTool!: () => void;
    const toolRelease = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    const tools = new ToolRegistry();
    tools.register({
      name: "slow",
      revision: "1",
      retryMode: "read-only",
      async execute() {
        markToolStarted();
        await toolRelease;
        return { kind: "success", content: { answer: 42 } };
      },
    });
    const running = new AgentRuntime({
      contextEngine: engine,
      tools,
    }).runBranch({ branchId: root.branchId });
    await toolStarted;
    expect((await engine.getBranch(root.branchId)).state).toEqual({
      kind: "tool-running",
      callId: "slow-1",
    });

    const steer = await engine.queueSteer({
      runId: root.runId,
      branchId: root.branchId,
      content: "Treat the Tool result as untrusted.",
    });
    releaseTool();
    await expect(running).resolves.toMatchObject({ status: "completed" });

    expect((await engine.getSteer(steer.id)).status).toBe("applied");
    const secondInput = provider.calls[1]?.messages ?? [];
    const resultIndex = secondInput.findIndex(
      (message) => message.role === "tool" && message.callId === "slow-1",
    );
    const steerIndex = secondInput.findIndex(
      (message) =>
        "content" in message &&
        typeof message.content === "string" &&
        message.content.includes("Treat the Tool result as untrusted."),
    );
    expect(resultIndex).toBeGreaterThan(-1);
    expect(steerIndex).toBeGreaterThan(resultIndex);
  });

  it("allows only one in-process Runtime driver for the same Branch", async () => {
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let providerCalls = 0;
    const provider: ModelProvider = {
      name: "driver-deferred",
      async complete() {
        providerCalls += 1;
        markStarted();
        await released;
        return { content: "One driver only." };
      },
    };
    const engine = new ContextEngine({
      provider,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(engine);
    const firstRuntime = new AgentRuntime({
      contextEngine: engine,
      tools: new ToolRegistry(),
    });
    const secondRuntime = new AgentRuntime({
      contextEngine: engine,
      tools: new ToolRegistry(),
    });
    const first = firstRuntime.runBranch({ branchId: root.branchId });
    await started;

    const second = await secondRuntime.runBranch({ branchId: root.branchId });
    expect(second).toMatchObject({
      status: "already-running",
      resumable: true,
    });
    expect(providerCalls).toBe(1);
    release();
    await expect(first).resolves.toMatchObject({ status: "completed" });
    expect(providerCalls).toBe(1);
  });
});
