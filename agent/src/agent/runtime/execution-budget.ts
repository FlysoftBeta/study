import { InvalidExecutionBudgetError } from "../errors.js";

/** Finite limits applied only to one runBranch invocation. */
export interface ExecutionBudget {
  readonly maxModelCalls: number;
  readonly maxToolCalls: number;
  readonly maxElapsedMs: number;
}

export const DEFAULT_EXECUTION_BUDGET: ExecutionBudget = Object.freeze({
  maxModelCalls: 16,
  maxToolCalls: 32,
  maxElapsedMs: 10 * 60 * 1_000,
});

export type ExecutionBudgetLimit =
  "model-calls" | "tool-calls" | "elapsed-time";

/** Resolves and validates invocation-local limits without touching domain state. */
export function resolveExecutionBudget(
  input: Partial<ExecutionBudget> = {},
): ExecutionBudget {
  const budget = { ...DEFAULT_EXECUTION_BUDGET, ...input };
  assertLimit("maxModelCalls", budget.maxModelCalls);
  assertLimit("maxToolCalls", budget.maxToolCalls);
  assertLimit("maxElapsedMs", budget.maxElapsedMs);
  return budget;
}

/** Pure check used before starting another model or Tool operation. */
export function checkExecutionBudget(input: {
  readonly budget: ExecutionBudget;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly elapsedMs: number;
  readonly nextOperation?: "model-call" | "tool-call";
}): ExecutionBudgetLimit | null {
  if (input.elapsedMs >= input.budget.maxElapsedMs) return "elapsed-time";
  if (
    input.nextOperation === "model-call" &&
    input.modelCalls >= input.budget.maxModelCalls
  ) {
    return "model-calls";
  }
  if (
    input.nextOperation === "tool-call" &&
    input.toolCalls >= input.budget.maxToolCalls
  ) {
    return "tool-calls";
  }
  return null;
}

function assertLimit(name: keyof ExecutionBudget, value: number): void {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new InvalidExecutionBudgetError(name, value);
  }
}
