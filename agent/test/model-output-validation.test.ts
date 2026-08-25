import { describe, expect, it } from "vitest";
import {
  AgentRuntime,
  ContextEngine,
  MonotonicIdGenerator,
  ProviderOutputValidationError,
  ToolRegistry,
  validateModelOutput,
  type ModelOutput,
  type ModelProvider,
} from "../src/index.js";
import { startedRoot, TestClock } from "./helpers.js";

async function runtimeWithProviderOutput(output: unknown): Promise<{
  readonly engine: ContextEngine;
  readonly runId: string;
  readonly branchId: string;
  readonly result: Awaited<ReturnType<AgentRuntime["runBranch"]>>;
}> {
  const provider: ModelProvider = {
    name: "untrusted-output",
    async complete() {
      return output as ModelOutput;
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
  return {
    engine,
    runId: root.runId,
    branchId: root.branchId,
    result,
  };
}

async function expectInvalidProviderOutput(output: unknown): Promise<void> {
  const fixture = await runtimeWithProviderOutput(output);
  expect(fixture.result).toMatchObject({
    status: "interrupted",
    resumable: true,
    error: { code: "INVALID_PROVIDER_OUTPUT" },
  });
  expect(await fixture.engine.getBranch(fixture.branchId)).toMatchObject({
    state: { kind: "ready-for-model" },
  });
  const calls = (await fixture.engine.getRunGraph(fixture.runId)).modelCalls;
  expect(calls).toHaveLength(1);
  expect(calls[0]?.status).toBe("failed");
  expect(calls[0]?.failure?.code).toBe("INVALID_PROVIDER_OUTPUT");
}

describe("Provider ModelOutput runtime validation", () => {
  it("fails an empty Provider output and restores the Branch", async () => {
    await expectInvalidProviderOutput({});
  });

  it("fails duplicate explicit Tool Call IDs without leaving active execution", async () => {
    const fixture = await runtimeWithProviderOutput({
      toolCalls: [
        {
          id: "duplicate",
          name: "lookup",
          arguments: { key: 1 },
          toolRevision: "1",
        },
        {
          id: "duplicate",
          name: "lookup",
          arguments: { key: 2 },
          toolRevision: "1",
        },
      ],
    });

    expect(fixture.result).toMatchObject({
      status: "interrupted",
      resumable: true,
      error: { code: "INVALID_PROVIDER_OUTPUT" },
    });
    const graph = await fixture.engine.getRunGraph(fixture.runId);
    expect(graph.modelCalls).toHaveLength(1);
    expect(graph.modelCalls[0]).toMatchObject({
      status: "failed",
      failure: { code: "INVALID_PROVIDER_OUTPUT" },
    });
    expect((await fixture.engine.getBranch(fixture.branchId)).state.kind).toBe(
      "ready-for-model",
    );
    expect(graph.modelCalls.some((call) => call.status === "started")).toBe(
      false,
    );
  });

  it.each([
    ["non-string content", { content: 42 }],
    [
      "empty Tool name",
      {
        toolCalls: [{ name: "", arguments: {}, toolRevision: "1" }],
      },
    ],
    [
      "empty Tool revision",
      {
        toolCalls: [{ name: "lookup", arguments: {}, toolRevision: "" }],
      },
    ],
    [
      "non-canonical Tool arguments",
      {
        toolCalls: [{ name: "lookup", arguments: 1n, toolRevision: "1" }],
      },
    ],
  ] as const)("fails %s", async (_label, output) => {
    await expectInvalidProviderOutput(output);
  });

  it.each([
    ["null output", null],
    ["array output", []],
    ["non-array toolCalls", { toolCalls: {} }],
    [
      "empty Tool Call ID",
      {
        toolCalls: [
          { id: "", name: "lookup", arguments: {}, toolRevision: "1" },
        ],
      },
    ],
    [
      "non-string environment identity",
      {
        toolCalls: [
          {
            name: "lookup",
            arguments: {},
            toolRevision: "1",
            environmentIdentity: 7,
          },
        ],
      },
    ],
  ] as const)("validator rejects %s", (_label, output) => {
    expect(() => validateModelOutput(output)).toThrow(
      ProviderOutputValidationError,
    );
  });

  it("rejects an invalid direct commit without terminalizing the ModelCall", async () => {
    const engine = new ContextEngine({
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(engine);
    const prepared = await engine.prepareModelCall(root.branchId);

    await expect(
      engine.commitModelOutput({
        modelCallId: prepared.modelCall.id,
        output: {},
      }),
    ).rejects.toBeInstanceOf(ProviderOutputValidationError);
    expect((await engine.getRunGraph(root.runId)).modelCalls[0]).toMatchObject({
      status: "started",
      failure: null,
    });
    expect((await engine.getBranch(root.branchId)).state).toEqual({
      kind: "model-streaming",
      modelCallId: prepared.modelCall.id,
    });

    await expect(
      engine.commitModelOutput({
        modelCallId: prepared.modelCall.id,
        output: { content: "Corrected direct commit." },
      }),
    ).resolves.toBeDefined();
    expect((await engine.getBranch(root.branchId)).state.kind).toBe(
      "model-output-committed",
    );
  });
});
