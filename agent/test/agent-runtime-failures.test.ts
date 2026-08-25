import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentRuntime,
  ContextEngine,
  JsonContextStore,
  MonotonicIdGenerator,
  ScriptedModelProvider,
  ToolRegistry,
  toolIdempotencyKey,
  type AgentRuntimeEvent,
  type Clock,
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

class ManualClock implements Clock {
  public constructor(private value = 1_700_000_000_000) {}

  public now(): number {
    return this.value;
  }

  public advance(milliseconds: number): void {
    this.value += milliseconds;
  }
}

describe("AgentRuntime failure and recovery boundaries", () => {
  it("returns interrupted after Provider failure while ContextEngine restores model readiness", async () => {
    const provider: ModelProvider = {
      name: "failing-provider",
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

    const result = await new AgentRuntime({
      contextEngine: engine,
      tools: new ToolRegistry(),
    }).runBranch({ branchId: root.branchId });

    expect(result).toMatchObject({
      status: "interrupted",
      resumable: true,
      error: { name: "Error", message: "provider unavailable" },
    });
    expect((await engine.getBranch(root.branchId)).state.kind).toBe(
      "ready-for-model",
    );
    expect((await engine.getRunGraph(root.runId)).modelCalls).toContainEqual(
      expect.objectContaining({
        status: "failed",
        failure: { name: "Error", message: "provider unavailable" },
      }),
    );
  });

  it("closes an explicitly cancelled Tool Call and stops before another model", async () => {
    const { engine, provider } = testEngine([
      {
        toolCalls: [
          {
            id: "cancelled-tool",
            name: "cancel",
            arguments: {},
            toolRevision: "1",
          },
        ],
      },
    ]);
    const root = await startedRoot(engine);
    const tools = new ToolRegistry();
    tools.register({
      name: "cancel",
      revision: "1",
      retryMode: "read-only",
      async execute() {
        return { kind: "cancelled", reason: "user stopped the Tool" };
      },
    });

    const result = await new AgentRuntime({
      contextEngine: engine,
      tools,
    }).runBranch({ branchId: root.branchId });

    expect(result).toMatchObject({
      status: "cancelled",
      reason: "user stopped the Tool",
    });
    expect(provider.calls).toHaveLength(1);
    expect((await engine.getBranch(root.branchId)).state.kind).toBe(
      "tool-result-committed",
    );
    const messages = await engine.getMaterializedContext(
      (await engine.getBranch(root.branchId)).contextRevisionId,
    );
    expect(messages.at(-1)).toMatchObject({
      role: "tool",
      callId: "cancelled-tool",
      resultKind: "cancelled",
      content: { cancelled: true, reason: "user stopped the Tool" },
    });
  });

  it("cancels a started Model Call through AbortSignal without leaving streaming state", async () => {
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const provider: ModelProvider = {
      name: "abort-provider",
      async complete(input) {
        markStarted();
        return new Promise((_resolve, reject) => {
          input.signal?.addEventListener(
            "abort",
            () => reject(signalAbortError(input.signal)),
            { once: true },
          );
        });
      },
    };
    const engine = new ContextEngine({
      provider,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(engine);
    const controller = new AbortController();
    const running = new AgentRuntime({
      contextEngine: engine,
      tools: new ToolRegistry(),
    }).runBranch({ branchId: root.branchId, signal: controller.signal });
    await started;
    controller.abort(new DOMException("stop model", "AbortError"));

    await expect(running).resolves.toMatchObject({
      status: "cancelled",
      reason: "stop model",
    });
    expect((await engine.getBranch(root.branchId)).state.kind).toBe(
      "ready-for-model",
    );
    expect((await engine.getRunGraph(root.runId)).modelCalls[0]).toMatchObject({
      status: "cancelled",
      cancellationReason: "stop model",
    });
  });

  it("closes a Tool aborted during execution before returning cancelled", async () => {
    const { engine } = testEngine([
      {
        toolCalls: [
          {
            id: "abort-tool",
            name: "slow",
            arguments: {},
            toolRevision: "1",
          },
        ],
      },
    ]);
    const root = await startedRoot(engine);
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const tools = new ToolRegistry();
    tools.register({
      name: "slow",
      revision: "1",
      retryMode: "idempotent",
      async execute(input) {
        markStarted();
        return new Promise((_resolve, reject) => {
          input.signal?.addEventListener(
            "abort",
            () => reject(signalAbortError(input.signal)),
            { once: true },
          );
        });
      },
    });
    const controller = new AbortController();
    const running = new AgentRuntime({
      contextEngine: engine,
      tools,
    }).runBranch({ branchId: root.branchId, signal: controller.signal });
    await started;
    controller.abort(new DOMException("stop tool", "AbortError"));

    await expect(running).resolves.toMatchObject({
      status: "cancelled",
      reason: "stop tool",
    });
    expect((await engine.getBranch(root.branchId)).state.kind).toBe(
      "tool-result-committed",
    );
    const messages = await engine.getMaterializedContext(
      (await engine.getBranch(root.branchId)).contextRevisionId,
    );
    expect(messages.at(-1)).toMatchObject({
      role: "tool",
      callId: "abort-tool",
      resultKind: "cancelled",
    });
  });

  it("does not start a Tool beyond budget and can resume remaining Calls", async () => {
    const { engine } = testEngine([
      {
        toolCalls: [
          {
            id: "budget-1",
            name: "lookup",
            arguments: { value: 1 },
            toolRevision: "1",
          },
          {
            id: "budget-2",
            name: "lookup",
            arguments: { value: 2 },
            toolRevision: "1",
          },
        ],
      },
      { content: "Budget resumed." },
    ]);
    const root = await startedRoot(engine);
    const order: string[] = [];
    const tools = new ToolRegistry();
    tools.register({
      name: "lookup",
      revision: "1",
      retryMode: "read-only",
      async execute(input) {
        order.push(input.callId);
        return { kind: "success", content: input.arguments };
      },
    });
    const runtime = new AgentRuntime({ contextEngine: engine, tools });

    const exhausted = await runtime.runBranch({
      branchId: root.branchId,
      budget: { maxToolCalls: 1 },
    });
    expect(exhausted).toMatchObject({
      status: "budget-exhausted",
      limit: "tool-calls",
    });
    expect(order).toEqual(["budget-1"]);
    expect((await engine.getBranch(root.branchId)).state).toEqual({
      kind: "tool-pending",
      callIds: ["budget-2"],
    });

    await expect(
      runtime.runBranch({ branchId: root.branchId }),
    ).resolves.toMatchObject({ status: "completed", toolCalls: 1 });
    expect(order).toEqual(["budget-1", "budget-2"]);
  });

  it("uses the injected Clock for elapsed-time budget without modifying Context", async () => {
    const clock = new ManualClock();
    const provider: ModelProvider = {
      name: "time-consuming",
      async complete() {
        clock.advance(101);
        return {
          toolCalls: [
            {
              id: "elapsed-tool",
              name: "lookup",
              arguments: {},
              toolRevision: "1",
            },
          ],
        };
      },
    };
    const engine = new ContextEngine({
      provider,
      idGenerator: new MonotonicIdGenerator(),
      clock,
    });
    const root = await startedRoot(engine);
    let toolExecutions = 0;
    const tools = new ToolRegistry();
    tools.register({
      name: "lookup",
      revision: "1",
      retryMode: "read-only",
      async execute() {
        toolExecutions += 1;
        return { kind: "success", content: null };
      },
    });

    const result = await new AgentRuntime({
      contextEngine: engine,
      tools,
      clock,
    }).runBranch({
      branchId: root.branchId,
      budget: { maxElapsedMs: 100 },
    });

    expect(result).toMatchObject({
      status: "budget-exhausted",
      limit: "elapsed-time",
    });
    expect(toolExecutions).toBe(0);
    expect((await engine.getBranch(root.branchId)).state).toEqual({
      kind: "tool-pending",
      callIds: ["elapsed-tool"],
    });
  });

  it("ignores Event sink exceptions without changing the completed Context", async () => {
    const { engine } = testEngine([{ content: "Events are passive." }]);
    const root = await startedRoot(engine);
    const events: AgentRuntimeEvent[] = [];
    const result = await new AgentRuntime({
      contextEngine: engine,
      tools: new ToolRegistry(),
      eventSink: {
        emit(event) {
          events.push(event);
          throw new Error("sink failed");
        },
      },
    }).runBranch({ branchId: root.branchId });

    expect(result.status).toBe("completed");
    expect(events.map((event) => event.kind)).toEqual([
      "runtime-started",
      "model-call-started",
      "model-call-completed",
      "branch-completed",
      "runtime-stopped",
    ]);
    const startedEvent = events.find(
      (event) => event.kind === "model-call-started",
    );
    const completedEvent = events.find(
      (event) => event.kind === "model-call-completed",
    );
    if (startedEvent?.kind !== "model-call-started") {
      throw new Error("expected model-call-started event");
    }
    expect(typeof startedEvent.modelCallId).toBe("string");
    expect(completedEvent).toMatchObject({
      kind: "model-call-completed",
      modelCallId: startedEvent.modelCallId,
    });
    expect((await engine.getBranch(root.branchId)).state.kind).toBe(
      "completed",
    );
  });

  it("requires explicit recovery for a persisted model-streaming Branch", async () => {
    const { engine, provider } = testEngine([{ content: "After recovery." }]);
    const root = await startedRoot(engine);
    await engine.prepareModelCall(root.branchId);
    const runtime = new AgentRuntime({
      contextEngine: engine,
      tools: new ToolRegistry(),
    });

    await expect(
      runtime.runBranch({ branchId: root.branchId }),
    ).resolves.toMatchObject({
      status: "interrupted",
      resumable: false,
      error: { code: "MODEL_CALL_RECOVERY_REQUIRED" },
    });
    expect(provider.calls).toHaveLength(0);
    await engine.recoverInterruptedExecutions();
    await expect(
      runtime.runBranch({ branchId: root.branchId }),
    ).resolves.toMatchObject({ status: "completed" });
  });

  it("recovers a persisted tool-running Call with the same idempotency key", async () => {
    const { engine } = testEngine([{ content: "Recovered Tool." }]);
    const root = await startedRoot(engine);
    const prepared = await engine.prepareModelCall(root.branchId);
    await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: {
        toolCalls: [
          {
            id: "running-recovery",
            name: "lookup",
            arguments: {},
            toolRevision: "1",
          },
        ],
      },
    });
    await engine.startTool(root.branchId, "running-recovery");
    const keys: string[] = [];
    const tools = new ToolRegistry();
    tools.register({
      name: "lookup",
      revision: "1",
      retryMode: "idempotent",
      async execute(input) {
        keys.push(input.idempotencyKey);
        return { kind: "success", content: "value" };
      },
    });

    await expect(
      new AgentRuntime({ contextEngine: engine, tools }).runBranch({
        branchId: root.branchId,
      }),
    ).resolves.toMatchObject({
      status: "completed",
      modelCalls: 1,
      toolCalls: 1,
    });
    expect(keys).toEqual([
      toolIdempotencyKey(root.runId, root.branchId, "running-recovery"),
    ]);
  });

  it("reopens a JSON Store at tool-pending and continues through final model output", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-runtime-reopen-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const firstProvider = new ScriptedModelProvider([
      {
        toolCalls: [
          {
            id: "persisted-tool",
            name: "lookup",
            arguments: { key: "x" },
            toolRevision: "1",
          },
        ],
      },
    ]);
    const firstEngine = new ContextEngine({
      store: await JsonContextStore.open(file),
      provider: firstProvider,
    });
    const root = await startedRoot(firstEngine);
    const firstResult = await new AgentRuntime({
      contextEngine: firstEngine,
      tools: new ToolRegistry(),
    }).runBranch({
      branchId: root.branchId,
      budget: { maxToolCalls: 0 },
    });
    expect(firstResult).toMatchObject({
      status: "budget-exhausted",
      limit: "tool-calls",
    });

    const secondProvider = new ScriptedModelProvider([
      { content: "Persisted Tool result received." },
    ]);
    const reopened = new ContextEngine({
      store: await JsonContextStore.open(file),
      provider: secondProvider,
    });
    const tools = new ToolRegistry();
    tools.register({
      name: "lookup",
      revision: "1",
      retryMode: "read-only",
      async execute() {
        return { kind: "success", content: { value: "persisted" } };
      },
    });

    await expect(
      new AgentRuntime({ contextEngine: reopened, tools }).runBranch({
        branchId: root.branchId,
      }),
    ).resolves.toMatchObject({
      status: "completed",
      modelCalls: 1,
      toolCalls: 1,
    });
    expect(
      secondProvider.calls[0]?.messages.map((message) => message.role),
    ).toEqual(["system", "user", "assistant", "tool"]);
    const final = await reopened.getMaterializedContext(
      (await reopened.getBranch(root.branchId)).contextRevisionId,
    );
    expect(final.at(-2)).toMatchObject({
      role: "tool",
      callId: "persisted-tool",
      resultKind: "success",
    });
    expect(final.at(-1)).toMatchObject({
      role: "assistant",
      content: "Persisted Tool result received.",
    });
  });

  it("reopens a JSON Store at model-output-committed and completes without another Provider call", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-final-reopen-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const firstEngine = new ContextEngine({
      store: await JsonContextStore.open(file),
      provider: new ScriptedModelProvider(),
    });
    const root = await startedRoot(firstEngine);
    const prepared = await firstEngine.prepareModelCall(root.branchId);
    await firstEngine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: { content: "Persisted final output." },
    });

    const reopenedProvider = new ScriptedModelProvider();
    const reopened = new ContextEngine({
      store: await JsonContextStore.open(file),
      provider: reopenedProvider,
    });
    await expect(
      new AgentRuntime({
        contextEngine: reopened,
        tools: new ToolRegistry(),
      }).runBranch({ branchId: root.branchId }),
    ).resolves.toMatchObject({ status: "completed", modelCalls: 0 });

    expect(reopenedProvider.calls).toHaveLength(0);
    const final = await reopened.getMaterializedContext(
      (await reopened.getBranch(root.branchId)).contextRevisionId,
    );
    expect(final.filter((message) => message.role === "assistant")).toEqual([
      expect.objectContaining({ content: "Persisted final output." }),
    ]);
  });

  it("persists output-time Steer as ready-for-model and consumes it after reopen", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-steer-reopen-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const firstEngine = new ContextEngine({
      store: await JsonContextStore.open(file),
      provider: new ScriptedModelProvider(),
    });
    const root = await startedRoot(firstEngine);
    const prepared = await firstEngine.prepareModelCall(root.branchId);
    await firstEngine.queueSteer({
      runId: root.runId,
      branchId: root.branchId,
      content: "Revise the persisted answer.",
    });
    await firstEngine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: { content: "Answer before Steer." },
    });
    expect((await firstEngine.getBranch(root.branchId)).state.kind).toBe(
      "ready-for-model",
    );

    const reopenedProvider = new ScriptedModelProvider([
      { content: "Answer after Steer." },
    ]);
    const reopened = new ContextEngine({
      store: await JsonContextStore.open(file),
      provider: reopenedProvider,
    });
    await expect(
      new AgentRuntime({
        contextEngine: reopened,
        tools: new ToolRegistry(),
      }).runBranch({ branchId: root.branchId }),
    ).resolves.toMatchObject({ status: "completed", modelCalls: 1 });

    expect(reopenedProvider.calls).toHaveLength(1);
    expect(
      reopenedProvider.calls[0]?.messages.some(
        (message) =>
          "content" in message &&
          typeof message.content === "string" &&
          message.content.includes("Revise the persisted answer."),
      ),
    ).toBe(true);
  });
});

function signalAbortError(signal: AbortSignal | undefined): Error {
  const reason = signal?.reason as unknown;
  return reason instanceof Error ? reason : new Error(String(reason));
}
