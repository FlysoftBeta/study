import { describe, expect, it } from "vitest";
import { AgentRuntime, ToolRegistry } from "../src/index.js";
import { startedRoot, testEngine } from "./helpers.js";

describe("AgentRuntime model loop", () => {
  it("completes a persisted final Model Output without calling the Provider again", async () => {
    const { engine, provider } = testEngine();
    const root = await startedRoot(engine);
    const prepared = await engine.prepareModelCall(root.branchId);
    await engine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: { content: "Already persisted final answer." },
    });
    expect((await engine.getBranch(root.branchId)).state.kind).toBe(
      "model-output-committed",
    );

    const result = await new AgentRuntime({
      contextEngine: engine,
      tools: new ToolRegistry(),
    }).runBranch({ branchId: root.branchId });

    expect(result).toMatchObject({
      status: "completed",
      modelCalls: 0,
      toolCalls: 0,
    });
    expect(provider.calls).toHaveLength(0);
    const messages = await engine.getMaterializedContext(
      (await engine.getBranch(root.branchId)).contextRevisionId,
    );
    expect(messages.filter((message) => message.role === "assistant")).toEqual([
      expect.objectContaining({ content: "Already persisted final answer." }),
    ]);
  });

  it("commits one ordinary answer and completes the Branch", async () => {
    const { engine, provider } = testEngine([{ content: "Final answer." }]);
    const root = await startedRoot(engine);
    const runtime = new AgentRuntime({
      contextEngine: engine,
      tools: new ToolRegistry(),
    });

    const result = await runtime.runBranch({ branchId: root.branchId });

    expect(result).toMatchObject({
      status: "completed",
      runId: root.runId,
      branchId: root.branchId,
      modelCalls: 1,
      toolCalls: 0,
    });
    expect(provider.calls).toHaveLength(1);
    expect(
      (
        await engine.getMaterializedContext(
          (await engine.getBranch(root.branchId)).contextRevisionId,
        )
      ).map((message) =>
        "content" in message ? message.content : "tool-call",
      ),
    ).toEqual(["Be precise.", "Analyze this file.", "Final answer."]);
    expect((await engine.getBranch(root.branchId)).state.kind).toBe(
      "completed",
    );
  });

  it("does not implicitly select the completed Run or Branch", async () => {
    const { engine } = testEngine([{ content: "Done." }]);
    const root = await startedRoot(engine);
    const runtime = new AgentRuntime({
      contextEngine: engine,
      tools: new ToolRegistry(),
    });

    await runtime.runBranch({ branchId: root.branchId });

    expect((await engine.getRunGraph(root.runId)).run).toMatchObject({
      status: "running",
      selectedBranchId: null,
    });
    expect((await engine.getTurn(root.turnId)).selectedRunId).toBeNull();
  });

  it("leaves a model-ready Branch untouched when its invocation budget is zero and resumes later", async () => {
    const { engine, provider } = testEngine([{ content: "After resume." }]);
    const root = await startedRoot(engine);
    const runtime = new AgentRuntime({
      contextEngine: engine,
      tools: new ToolRegistry(),
    });

    const exhausted = await runtime.runBranch({
      branchId: root.branchId,
      budget: { maxModelCalls: 0 },
    });
    expect(exhausted).toMatchObject({
      status: "budget-exhausted",
      limit: "model-calls",
      resumable: true,
    });
    expect(provider.calls).toHaveLength(0);
    expect((await engine.getBranch(root.branchId)).state.kind).toBe(
      "ready-for-model",
    );

    await expect(
      runtime.runBranch({ branchId: root.branchId }),
    ).resolves.toMatchObject({ status: "completed", modelCalls: 1 });
  });

  it("reports an already terminal Branch without another Provider call", async () => {
    const { engine, provider } = testEngine([{ content: "Only once." }]);
    const root = await startedRoot(engine);
    const runtime = new AgentRuntime({
      contextEngine: engine,
      tools: new ToolRegistry(),
    });
    await runtime.runBranch({ branchId: root.branchId });

    const result = await runtime.runBranch({ branchId: root.branchId });

    expect(result).toMatchObject({
      status: "already-terminal",
      branchState: "completed",
    });
    expect(provider.calls).toHaveLength(1);
  });
});
