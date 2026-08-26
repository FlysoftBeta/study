import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentRuntime,
  ContextEngine,
  InMemoryContextStore,
  JsonContextStore,
  MonotonicIdGenerator,
  OPEN_EXPLORATION_TOOL_NAME,
  CLOSE_EXPLORATION_TOOL_NAME,
  ReservedToolNameError,
  ScriptedModelProvider,
  ToolRegistry,
  type ContextStoreSnapshot,
  type AgentRuntimeEvent,
  type AgentRunResult,
  type ModelProvider,
  type ModelProviderRequest,
  type ModelOutput,
} from "../src/index.js";
import { startedRoot, TestClock } from "./helpers.js";

const temporaryDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true })),
  );
});

class FailingControlStore extends InMemoryContextStore {
  private failNext = false;

  public failNextPersistence(): void {
    this.failNext = true;
  }

  protected override async persistBeforeCommit(
    snapshot: ContextStoreSnapshot,
  ): Promise<void> {
    void snapshot;
    if (!this.failNext) return;
    this.failNext = false;
    throw new Error("injected control persistence failure");
  }
}

class BlockingHandoffProvider implements ModelProvider {
  public readonly name = "blocking-handoff";
  private callCount = 0;

  public async complete(input: ModelProviderRequest): Promise<ModelOutput> {
    this.callCount += 1;
    if (this.callCount === 1) return openOutput();
    if (this.callCount === 2) return closeOutput("squash");
    return new Promise<ModelOutput>((_resolve, reject) => {
      const rejectOnAbort = () => reject(new Error("handoff test aborted"));
      if (input.signal?.aborted === true) {
        rejectOnAbort();
        return;
      }
      input.signal?.addEventListener("abort", rejectOnAbort, { once: true });
    });
  }
}

function openOutput(
  argumentsValue: unknown = { goal: "try an alternative" },
): ModelOutput {
  return {
    content: "I will explore an alternative.",
    toolCalls: [
      {
        id: "open-control",
        name: OPEN_EXPLORATION_TOOL_NAME,
        arguments: argumentsValue,
        toolRevision: "1",
      },
    ],
  };
}

function closeOutput(
  disposition: "keep" | "squash",
  retainedSummary = "The alternative was rejected; use the stable plan.",
): ModelOutput {
  return {
    content: "Exploration is complete.",
    toolCalls: [
      {
        id: "close-control",
        name: CLOSE_EXPLORATION_TOOL_NAME,
        arguments:
          disposition === "keep"
            ? { disposition: "keep" }
            : {
                disposition: "squash",
                retainedSummary,
                externalEffectsAssertion: "none-or-read-only",
              },
        toolRevision: "1",
      },
    ],
  };
}

function runtimeFixture(outputs: readonly ModelOutput[]) {
  const provider = new ScriptedModelProvider(outputs);
  const store = new InMemoryContextStore();
  const engine = new ContextEngine({
    store,
    provider,
    idGenerator: new MonotonicIdGenerator(),
    clock: new TestClock(),
  });
  const tools = new ToolRegistry();
  return { provider, store, engine, tools };
}

async function pendingControl(
  engine: ContextEngine,
  branchId: string,
  output: ModelOutput,
) {
  const prepared = await engine.prepareModelCall(branchId, {
    createExplorationCheckpoint: true,
  });
  await engine.commitModelOutput({
    modelCallId: prepared.modelCall.id,
    output,
  });
  const callId = output.toolCalls?.[0]?.id;
  if (callId === undefined) throw new Error("missing control call ID");
  return { prepared, callId };
}

describe("model-managed Exploration control", () => {
  it("uses the producing ModelCall input as Prefix and keeps open protocol in the suffix", async () => {
    const { engine } = runtimeFixture([]);
    const root = await startedRoot(engine);
    const pending = await pendingControl(engine, root.branchId, openOutput());
    const result = await engine.executeExplorationControl({
      branchId: root.branchId,
      callId: pending.callId,
      requestId: "execute-open",
    });
    if (result.kind !== "opened") throw new Error("expected opened control");
    const scope = await engine.getExplorationScope(result.scopeId);
    const checkpoint = await engine.getPrefixCheckpoint(scope.checkpointId);
    expect(checkpoint.contextRevisionId).toBe(
      pending.prepared.modelCall.inputContextRevisionId,
    );
    const source = await engine.getContextRevision(
      result.branch.contextRevisionId,
    );
    const prefix = await engine.getContextRevision(
      checkpoint.contextRevisionId,
    );
    const suffixKinds = await Promise.all(
      source.blockIds
        .slice(prefix.blockIds.length)
        .map(async (blockId) => (await engine.getBlock(blockId)).kind),
    );
    expect(suffixKinds).toEqual([
      "assistant-message",
      "tool-call",
      "tool-result",
    ]);
  });

  it("runs open -> ordinary Tool -> close keep and retains the complete exploration", async () => {
    const data = runtimeFixture([
      openOutput(),
      {
        content: "Use lookup during exploration.",
        toolCalls: [
          {
            id: "lookup-call",
            name: "lookup",
            arguments: { query: "useful" },
            toolRevision: "1",
          },
        ],
      },
      closeOutput("keep"),
      { content: "Final answer after useful exploration." },
    ]);
    data.tools.register({
      name: "lookup",
      revision: "1",
      retryMode: "read-only",
      async execute() {
        return { kind: "success", content: "useful result" };
      },
    });
    const root = await startedRoot(data.engine);
    const runtime = new AgentRuntime({
      contextEngine: data.engine,
      tools: data.tools,
      contextControl: { exploration: "enabled" },
    });
    const result = await runtime.runBranch({ branchId: root.branchId });
    expect(result).toMatchObject({
      status: "completed",
      branchId: root.branchId,
    });
    const scopes = (await data.store.exportSnapshot()).explorationScopes;
    expect(scopes).toHaveLength(1);
    const scope = scopes[0];
    if (scope === undefined) throw new Error("missing Exploration Scope");
    const closure = await data.engine.getExplorationClosure(scope.id);
    expect(closure?.disposition).toBe("keep");
    const finalWire = JSON.stringify(data.provider.calls.at(-1)?.messages);
    expect(finalWire).toContain("useful result");
    expect(data.provider.calls[0]?.tools?.map((tool) => tool.name)).toEqual([
      CLOSE_EXPLORATION_TOOL_NAME,
      OPEN_EXPLORATION_TOOL_NAME,
      "lookup",
    ]);
  });

  it("squashes source trace, switches Runtime ownership, and completes the result Branch", async () => {
    const data = runtimeFixture([
      openOutput(),
      {
        content: "Probe a bad path.",
        toolCalls: [
          {
            id: "lookup-call",
            name: "lookup",
            arguments: { query: "garbage" },
            toolRevision: "1",
          },
        ],
      },
      closeOutput("squash"),
      { content: "Final answer from the retained conclusion." },
    ]);
    data.tools.register({
      name: "lookup",
      revision: "1",
      retryMode: "read-only",
      async execute() {
        return { kind: "success", content: "garbage tool result" };
      },
    });
    const root = await startedRoot(data.engine);
    const runtime = new AgentRuntime({
      contextEngine: data.engine,
      tools: data.tools,
      contextControl: { exploration: "enabled" },
    });
    const result = await runtime.runBranch({ branchId: root.branchId });
    expect(result.status).toBe("completed");
    expect(result.branchId).not.toBe(root.branchId);
    const source = await data.engine.getBranch(root.branchId);
    expect(source.disposition.kind).toBe("superseded-by-squash");
    const snapshot = await data.store.exportSnapshot();
    const closure = snapshot.explorationClosures[0];
    expect(closure?.disposition).toBe("squash");
    expect(
      snapshot.observations.some(
        (observation) => observation.content === "garbage tool result",
      ),
    ).toBe(true);
    const finalRequest = data.provider.calls.at(-1);
    expect(finalRequest?.continuation).toBeNull();
    const finalWire = JSON.stringify(finalRequest?.messages);
    expect(finalWire).toContain("The alternative was rejected");
    expect(finalWire).not.toContain("garbage tool result");
    expect(finalWire).not.toContain("Probe a bad path");
  });

  it("turns close-without-active-Scope into a normal Tool error Observation", async () => {
    const data = runtimeFixture([
      closeOutput("keep"),
      { content: "Recovered after control error." },
    ]);
    const root = await startedRoot(data.engine);
    const runtime = new AgentRuntime({
      contextEngine: data.engine,
      tools: data.tools,
      contextControl: { exploration: "enabled" },
    });
    expect(await runtime.runBranch({ branchId: root.branchId })).toMatchObject({
      status: "completed",
    });
    const errors = (await data.store.exportSnapshot()).observations.filter(
      (observation) => observation.resultKind === "error",
    );
    expect(errors).toHaveLength(1);
    expect(JSON.stringify(errors[0]?.content)).toContain(
      "EXPLORATION_SCOPE_NOT_ACTIVE",
    );
  });

  it.each([
    ["extra field", { goal: "valid", extra: true }],
    ["array", ["not", "an", "object"]],
    ["Date", new Date(0)],
  ])("rejects malformed %s arguments and continues", async (_name, args) => {
    const data = runtimeFixture([
      openOutput(args),
      { content: "Recovered after malformed control." },
    ]);
    const root = await startedRoot(data.engine);
    const runtime = new AgentRuntime({
      contextEngine: data.engine,
      tools: data.tools,
      contextControl: { exploration: "enabled" },
    });
    expect(await runtime.runBranch({ branchId: root.branchId })).toMatchObject({
      status: "completed",
    });
    expect(
      await data.engine.getActiveExplorationScope(root.branchId),
    ).toBeNull();
  });

  it("rejects nested open as a Tool error and never invokes a Registry handler", async () => {
    const data = runtimeFixture([
      openOutput(),
      {
        ...openOutput({ goal: "nested" }),
        toolCalls: [
          {
            id: "nested-open",
            name: OPEN_EXPLORATION_TOOL_NAME,
            arguments: { goal: "nested" },
            toolRevision: "1",
          },
        ],
      },
      { content: "Continue with the original exploration." },
    ]);
    const root = await startedRoot(data.engine);
    const runtime = new AgentRuntime({
      contextEngine: data.engine,
      tools: data.tools,
      contextControl: { exploration: "enabled" },
    });
    expect(await runtime.runBranch({ branchId: root.branchId })).toMatchObject({
      status: "completed",
    });
    expect((await data.store.exportSnapshot()).explorationScopes).toHaveLength(
      1,
    );
    expect(
      (await data.store.exportSnapshot()).observations.some(
        (observation) =>
          observation.resultKind === "error" &&
          JSON.stringify(observation.content).includes(
            "EXPLORATION_SCOPE_ALREADY_ACTIVE",
          ),
      ),
    ).toBe(true);
  });

  it("keeps exploration disabled by default and returns TOOL_UNAVAILABLE", async () => {
    const data = runtimeFixture([
      openOutput(),
      { content: "Continue without Context control." },
    ]);
    const root = await startedRoot(data.engine);
    const runtime = new AgentRuntime({
      contextEngine: data.engine,
      tools: data.tools,
    });
    expect(await runtime.runBranch({ branchId: root.branchId })).toMatchObject({
      status: "completed",
    });
    expect(data.provider.calls[0]?.tools).toBeUndefined();
    expect(
      await data.engine.getActiveExplorationScope(root.branchId),
    ).toBeNull();
    expect(
      JSON.stringify((await data.store.exportSnapshot()).observations),
    ).toContain("TOOL_UNAVAILABLE");
  });

  it("reserves every context.* Registry name", () => {
    const tools = new ToolRegistry();
    expect(() =>
      tools.register({
        name: "context.exploration.open",
        revision: "1",
        retryMode: "read-only",
        async execute() {
          return { kind: "success", content: "must not run" };
        },
      }),
    ).toThrow(ReservedToolNameError);
  });

  it("reconstructs committed open and squash after JSON reopen without duplicates", async () => {
    const directory = await mkdtemp(join(tmpdir(), "control-reopen-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const firstStore = await JsonContextStore.open(file);
    const first = new ContextEngine({
      store: firstStore,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(first);
    const openedPending = await pendingControl(
      first,
      root.branchId,
      openOutput(),
    );
    const openInput = {
      branchId: root.branchId,
      callId: openedPending.callId,
      requestId: "persisted-open-control",
    };
    const opened = await first.executeExplorationControl(openInput);
    if (opened.kind !== "opened") throw new Error("expected open");
    const closePending = await pendingControl(
      first,
      root.branchId,
      closeOutput("squash"),
    );
    const closeInput = {
      branchId: root.branchId,
      callId: closePending.callId,
      requestId: "persisted-close-control",
    };
    const squashed = await first.executeExplorationControl(closeInput);
    if (squashed.kind !== "squashed") throw new Error("expected squash");

    const reopenedStore = await JsonContextStore.open(file);
    const reopened = new ContextEngine({ store: reopenedStore });
    expect(await reopened.executeExplorationControl(openInput)).toMatchObject({
      kind: "opened",
      scopeId: opened.scopeId,
    });
    expect(await reopened.executeExplorationControl(closeInput)).toMatchObject({
      kind: "squashed",
      closureId: squashed.closureId,
      resultBranch: { id: squashed.resultBranch.id },
    });
    const snapshot = await reopenedStore.exportSnapshot();
    expect(snapshot.explorationScopes).toHaveLength(1);
    expect(snapshot.explorationClosures).toHaveLength(1);
    expect(snapshot.prefixSquashes).toHaveLength(1);
    expect(snapshot.branches).toHaveLength(2);
  });

  it("applies a queued Steer only after the control Tool Result SafePoint", async () => {
    const { engine } = runtimeFixture([]);
    const root = await startedRoot(engine);
    const pending = await pendingControl(engine, root.branchId, openOutput());
    const steer = await engine.queueSteer({
      runId: root.runId,
      branchId: root.branchId,
      content: "new user direction",
    });
    const opened = await engine.executeExplorationControl({
      branchId: root.branchId,
      callId: pending.callId,
      requestId: "steered-control",
    });
    expect(opened.kind).toBe("opened");
    expect(await engine.getSteer(steer.id)).toMatchObject({
      status: "applied",
    });
    const graph = await engine.getRunGraph(root.runId);
    expect(
      graph.safePoints.some((point) => point.kind === "after-tool-result"),
    ).toBe(true);
    expect((await engine.getBranch(root.branchId)).state.kind).toBe(
      "ready-for-model",
    );
  });

  it("ignores EventSink failures after committed control mutations", async () => {
    const data = runtimeFixture([
      openOutput(),
      closeOutput("squash"),
      { content: "Final despite broken telemetry." },
    ]);
    const root = await startedRoot(data.engine);
    const runtime = new AgentRuntime({
      contextEngine: data.engine,
      tools: data.tools,
      contextControl: { exploration: "enabled" },
      eventSink: {
        emit() {
          throw new Error("telemetry offline");
        },
      },
    });
    const result = await runtime.runBranch({ branchId: root.branchId });
    expect(result.status).toBe("completed");
    expect(result.branchId).not.toBe(root.branchId);
    expect(
      (await data.store.exportSnapshot()).explorationClosures,
    ).toHaveLength(1);
  });

  it("returns branch-handoff-conflict when another Runtime acquires the result Branch", async () => {
    const provider = new BlockingHandoffProvider();
    const engine = new ContextEngine({
      provider,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(engine);
    const abortSecond = new AbortController();
    const secondRunRef: { current: Promise<AgentRunResult> | null } = {
      current: null,
    };
    let secondStartedResolve: (() => void) | undefined;
    const secondStarted = new Promise<void>((resolve) => {
      secondStartedResolve = resolve;
    });
    const secondRuntimeRef: { current: AgentRuntime | null } = {
      current: null,
    };
    const eventSink = {
      async emit(event: AgentRuntimeEvent) {
        if (event.kind === "exploration-squashed") {
          const resultBranchId = event.resultBranchId;
          if (resultBranchId === undefined)
            throw new Error("missing result Branch");
          const secondRuntime = secondRuntimeRef.current;
          if (secondRuntime === null) throw new Error("missing second Runtime");
          secondRunRef.current = secondRuntime.runBranch({
            branchId: resultBranchId,
            signal: abortSecond.signal,
          });
          await secondStarted;
        } else if (
          event.kind === "model-call-started" &&
          event.branchId !== root.branchId
        ) {
          secondStartedResolve?.();
        }
      },
    };
    const firstRuntime = new AgentRuntime({
      contextEngine: engine,
      tools: new ToolRegistry(),
      contextControl: { exploration: "enabled" },
      eventSink,
    });
    secondRuntimeRef.current = new AgentRuntime({
      contextEngine: engine,
      tools: new ToolRegistry(),
      contextControl: { exploration: "enabled" },
      eventSink,
    });

    const result = await firstRuntime.runBranch({ branchId: root.branchId });
    expect(result).toMatchObject({
      status: "branch-handoff-conflict",
      sourceBranchId: root.branchId,
      resumable: true,
    });
    abortSecond.abort("handoff conflict observed");
    const activeSecondRun = secondRunRef.current;
    if (activeSecondRun === null)
      throw new Error("second Runtime did not start");
    expect(await activeSecondRun).toMatchObject({ status: "cancelled" });
  });

  it("rolls back Tool Result, Observation, Scope, SafePoint, and ledger together", async () => {
    const store = new FailingControlStore();
    const engine = new ContextEngine({
      store,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(engine);
    const pending = await pendingControl(engine, root.branchId, openOutput());
    const before = await store.exportSnapshot();
    store.failNextPersistence();
    await expect(
      engine.executeExplorationControl({
        branchId: root.branchId,
        callId: pending.callId,
        requestId: "rollback-control",
      }),
    ).rejects.toThrow("injected control persistence failure");
    expect(await store.exportSnapshot()).toEqual(before);
  });
});
