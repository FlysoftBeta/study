import {
  ContextEngine,
  MonotonicIdGenerator,
  ScriptedModelProvider,
  type Clock,
  type ModelOutput,
} from "../src/index.js";

export class TestClock implements Clock {
  private value = 1_700_000_000_000;

  public now(): number {
    this.value += 1;
    return this.value;
  }
}

export function testEngine(outputs: readonly ModelOutput[] = []): {
  readonly engine: ContextEngine;
  readonly provider: ScriptedModelProvider;
} {
  const provider = new ScriptedModelProvider(outputs);
  return {
    provider,
    engine: new ContextEngine({
      provider,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    }),
  };
}

export async function startedRoot(engine: ContextEngine): Promise<{
  readonly conversationId: string;
  readonly turnId: string;
  readonly runId: string;
  readonly branchId: string;
}> {
  const conversation = await engine.createConversation({
    mode: "interactive",
    systemInstructions: ["Be precise."],
  });
  const turn = await engine.createTurn({
    conversationId: conversation.id,
    parentTurnId: null,
    userContent: "Analyze this file.",
  });
  const { run, rootBranch } = await engine.startRun({ turnId: turn.id });
  return {
    conversationId: conversation.id,
    turnId: turn.id,
    runId: run.id,
    branchId: rootBranch.id,
  };
}
