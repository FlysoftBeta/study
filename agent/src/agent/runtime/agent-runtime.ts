import { ContextEngineError } from "../../context/errors.js";
import type { ContextEngine } from "../../context/facade/context-engine.js";
import type {
  ExecutionBranch,
  ModelCall,
} from "../../context/model/execution.js";
import {
  SystemClock,
  type Clock,
  type ExecutionBranchId,
} from "../../context/model/ids.js";
import type {
  AgentRunResult,
  SerializedRuntimeError,
} from "../model/agent-run-result.js";
import type {
  AgentRuntimeEvent,
  AgentRuntimeEventSink,
} from "../model/runtime-event.js";
import type { ToolRegistry } from "../tool/tool-registry.js";
import {
  ToolExecutor,
  type ToolExecutorOutcome,
} from "../tool/tool-executor.js";
import { AgentRunCoordinator } from "./agent-run-coordinator.js";
import {
  checkExecutionBudget,
  resolveExecutionBudget,
  type ExecutionBudget,
  type ExecutionBudgetLimit,
} from "./execution-budget.js";

/** Dependencies for one thin Runtime process orchestrator. */
export interface AgentRuntimeOptions {
  readonly contextEngine: ContextEngine;
  readonly tools: ToolRegistry;
  readonly eventSink?: AgentRuntimeEventSink;
  readonly clock?: Clock;
}

/** Starts or resumes one already-created Execution Branch. */
export interface RunBranchInput {
  readonly branchId: ExecutionBranchId;
  readonly signal?: AbortSignal;
  readonly budget?: Partial<ExecutionBudget>;
}

const coordinatorsByEngine = new WeakMap<ContextEngine, AgentRunCoordinator>();

/**
 * Process orchestrator over ContextEngine. It owns no Branch cursor or message
 * array: every loop step rereads the facade before choosing one public mutation.
 */
export class AgentRuntime {
  private readonly contextEngine: ContextEngine;
  private readonly eventSink: AgentRuntimeEventSink | undefined;
  private readonly clock: Clock;
  private readonly coordinator: AgentRunCoordinator;
  private readonly toolExecutor: ToolExecutor;

  public constructor(options: AgentRuntimeOptions) {
    this.contextEngine = options.contextEngine;
    this.eventSink = options.eventSink;
    this.clock = options.clock ?? new SystemClock();
    this.coordinator = sharedCoordinator(options.contextEngine);
    this.toolExecutor = new ToolExecutor(options.contextEngine, options.tools);
  }

  /**
   * Drives one Branch until final output or an explicit stopping boundary.
   * Context/domain/provider failures are classified in AgentRunResult; unexpected
   * programming and Store adapter failures reject the Promise for explicit recovery.
   */
  public async runBranch(input: RunBranchInput): Promise<AgentRunResult> {
    const initial = await this.contextEngine.getBranch(input.branchId);
    const release = this.coordinator.tryAcquire(input.branchId);
    if (release === undefined) {
      const result: AgentRunResult = {
        status: "already-running",
        runId: initial.runId,
        branchId: initial.id,
        resumable: true,
      };
      await this.emit({
        kind: "runtime-stopped",
        runId: initial.runId,
        branchId: initial.id,
        timestamp: this.clock.now(),
        status: result.status,
      });
      return result;
    }

    await this.emit({
      kind: "runtime-started",
      runId: initial.runId,
      branchId: initial.id,
      timestamp: this.clock.now(),
    });
    try {
      const result = await this.runOwned(initial, input);
      await this.emit({
        kind: "runtime-stopped",
        runId: result.runId,
        branchId: result.branchId,
        timestamp: this.clock.now(),
        status: result.status,
      });
      return result;
    } catch (error) {
      await this.emit({
        kind: "runtime-stopped",
        runId: initial.runId,
        branchId: initial.id,
        timestamp: this.clock.now(),
        status: "interrupted",
      });
      throw error;
    } finally {
      release();
    }
  }

  private async runOwned(
    initial: ExecutionBranch,
    input: RunBranchInput,
  ): Promise<AgentRunResult> {
    const budget = resolveExecutionBudget(input.budget);
    const startedAt = this.clock.now();
    let modelCalls = 0;
    let toolCalls = 0;

    for (;;) {
      const branch = await this.contextEngine.getBranch(initial.id);
      const graph = await this.contextEngine.getRunGraph(branch.runId);

      if (branch.state.kind === "completed" || branch.state.kind === "failed") {
        return {
          status: "already-terminal",
          runId: branch.runId,
          branchId: branch.id,
          branchState: branch.state.kind,
        };
      }
      if (graph.run.status === "cancelled") {
        return {
          status: "cancelled",
          runId: branch.runId,
          branchId: branch.id,
          reason: graph.run.cancellationReason ?? "Run was cancelled.",
        };
      }
      if (graph.run.status === "completed" || graph.run.status === "failed") {
        return interrupted(
          branch,
          {
            name: "RunTerminalError",
            message: `Run '${graph.run.id}' is already ${graph.run.status}.`,
            code: "RUN_TERMINAL",
          },
          false,
        );
      }

      switch (branch.state.kind) {
        case "model-output-committed":
          return this.completeCommittedBranch(branch, modelCalls, toolCalls);

        case "ready-for-model":
        case "tool-result-committed": {
          if (input.signal?.aborted === true) {
            return cancelled(branch, abortReason(input.signal));
          }
          const limit = this.budgetLimit(
            budget,
            startedAt,
            modelCalls,
            toolCalls,
            "model-call",
          );
          if (limit !== null) return this.budgetResult(branch, limit);

          let prepared: Awaited<ReturnType<ContextEngine["prepareModelCall"]>>;
          try {
            prepared = await this.contextEngine.prepareModelCall(branch.id);
          } catch (error) {
            if (error instanceof ContextEngineError) {
              const current = await this.contextEngine.getBranch(branch.id);
              return interrupted(
                current,
                serializeRuntimeError(error),
                isResumable(current),
              );
            }
            throw error;
          }
          await this.emit({
            kind: "model-call-started",
            runId: branch.runId,
            branchId: branch.id,
            timestamp: this.clock.now(),
            modelCallId: prepared.modelCall.id,
          });
          modelCalls += 1;

          let committed: Awaited<ReturnType<ContextEngine["runModelCall"]>>;
          try {
            committed = await this.contextEngine.runPreparedModelCall(
              prepared.modelCall.id,
              input.signal,
            );
          } catch (error) {
            const failedCall = (
              await this.contextEngine.getRunGraph(branch.runId)
            ).modelCalls.find((call) => call.id === prepared.modelCall.id);
            const serialized = serializeRuntimeError(error);
            await this.emit({
              kind: "model-call-failed",
              runId: branch.runId,
              branchId: branch.id,
              timestamp: this.clock.now(),
              modelCallId: prepared.modelCall.id,
              error: serialized,
            });
            if (isAborted(input.signal) || failedCall?.status === "cancelled") {
              return cancelled(
                branch,
                failedCall?.cancellationReason ??
                  abortReason(input.signal, error),
              );
            }
            if (
              failedCall?.status === "failed" ||
              error instanceof ContextEngineError
            ) {
              const current = await this.contextEngine.getBranch(branch.id);
              return interrupted(current, serialized, isResumable(current));
            }
            throw error;
          }

          const completedCall = await this.completedModelCall(
            branch.runId,
            committed.safePoint.id,
          );
          await this.emit({
            kind: "model-call-completed",
            runId: branch.runId,
            branchId: branch.id,
            timestamp: this.clock.now(),
            modelCallId: completedCall.id,
          });
          if (isAborted(input.signal)) {
            return cancelled(branch, abortReason(input.signal));
          }
          break;
        }

        case "tool-pending": {
          if (input.signal?.aborted === true) {
            return cancelled(branch, abortReason(input.signal));
          }
          const callId = branch.state.callIds[0];
          if (callId === undefined) {
            return interrupted(
              branch,
              {
                name: "ToolProtocolError",
                message: "tool-pending state contains no Tool Call IDs.",
                code: "TOOL_PROTOCOL_ERROR",
              },
              false,
            );
          }
          const limit = this.budgetLimit(
            budget,
            startedAt,
            modelCalls,
            toolCalls,
            "tool-call",
          );
          if (limit !== null) return this.budgetResult(branch, limit);
          toolCalls += 1;
          let outcome: ToolExecutorOutcome;
          try {
            outcome = await this.executeTool(
              branch,
              callId,
              "pending",
              input.signal,
            );
          } catch (error) {
            if (error instanceof ContextEngineError) {
              const current = await this.contextEngine.getBranch(branch.id);
              return interrupted(
                current,
                serializeRuntimeError(error),
                isResumable(current),
              );
            }
            throw error;
          }
          if (outcome.kind === "cancelled") {
            return cancelled(branch, outcome.reason);
          }
          break;
        }

        case "tool-running": {
          const limit = this.budgetLimit(
            budget,
            startedAt,
            modelCalls,
            toolCalls,
            "tool-call",
          );
          if (limit !== null) return this.budgetResult(branch, limit);
          toolCalls += 1;
          let outcome: ToolExecutorOutcome;
          try {
            outcome = await this.executeTool(
              branch,
              branch.state.callId,
              "running",
              input.signal,
            );
          } catch (error) {
            if (error instanceof ContextEngineError) {
              const current = await this.contextEngine.getBranch(branch.id);
              return interrupted(
                current,
                serializeRuntimeError(error),
                isResumable(current),
              );
            }
            throw error;
          }
          if (outcome.kind === "cancelled") {
            return cancelled(branch, outcome.reason);
          }
          break;
        }

        case "model-streaming":
          return interrupted(
            branch,
            {
              name: "InterruptedModelCallError",
              message:
                "Branch has a persisted streaming Model Call; run explicit ContextEngine recovery before resuming.",
              code: "MODEL_CALL_RECOVERY_REQUIRED",
            },
            false,
          );

        case "paused":
          return interrupted(
            branch,
            {
              name: "BranchPausedError",
              message: branch.state.reason,
              code: "BRANCH_PAUSED",
            },
            true,
          );
      }
    }
  }

  private async completeCommittedBranch(
    branch: ExecutionBranch,
    modelCalls: number,
    toolCalls: number,
  ): Promise<AgentRunResult> {
    let completedBranch: ExecutionBranch;
    try {
      completedBranch = await this.contextEngine.completeBranch(branch.id);
    } catch (error) {
      if (error instanceof ContextEngineError) {
        const current = await this.contextEngine.getBranch(branch.id);
        return interrupted(
          current,
          serializeRuntimeError(error),
          isResumable(current),
        );
      }
      throw error;
    }
    await this.emit({
      kind: "branch-completed",
      runId: completedBranch.runId,
      branchId: completedBranch.id,
      timestamp: this.clock.now(),
      contextRevisionId: completedBranch.contextRevisionId,
    });
    return {
      status: "completed",
      runId: completedBranch.runId,
      branchId: completedBranch.id,
      finalContextRevisionId: completedBranch.contextRevisionId,
      modelCalls,
      toolCalls,
    };
  }

  private async executeTool(
    branch: ExecutionBranch,
    callId: string,
    state: "pending" | "running",
    signal: AbortSignal | undefined,
  ): Promise<ToolExecutorOutcome> {
    await this.emit({
      kind: "tool-started",
      runId: branch.runId,
      branchId: branch.id,
      timestamp: this.clock.now(),
      callId,
    });
    const outcome = await this.toolExecutor.execute({
      branchId: branch.id,
      callId,
      state,
      ...(signal === undefined ? {} : { signal }),
    });

    if (outcome.kind === "success") {
      await this.emit({
        kind: "tool-completed",
        runId: branch.runId,
        branchId: branch.id,
        timestamp: this.clock.now(),
        callId,
        observationId: outcome.observationId,
      });
    } else if (outcome.kind === "error") {
      await this.emit({
        kind: "tool-failed",
        runId: branch.runId,
        branchId: branch.id,
        timestamp: this.clock.now(),
        callId,
        observationId: outcome.observationId,
        error: outcome.error,
      });
    } else {
      await this.emit({
        kind: "tool-completed",
        runId: branch.runId,
        branchId: branch.id,
        timestamp: this.clock.now(),
        callId,
        observationId: outcome.observationId,
      });
    }
    return outcome;
  }

  private budgetLimit(
    budget: ExecutionBudget,
    startedAt: number,
    modelCalls: number,
    toolCalls: number,
    nextOperation: "model-call" | "tool-call",
  ): ExecutionBudgetLimit | null {
    return checkExecutionBudget({
      budget,
      modelCalls,
      toolCalls,
      elapsedMs: Math.max(0, this.clock.now() - startedAt),
      nextOperation,
    });
  }

  private async budgetResult(
    branch: ExecutionBranch,
    limit: ExecutionBudgetLimit,
  ): Promise<AgentRunResult> {
    await this.emit({
      kind: "budget-exhausted",
      runId: branch.runId,
      branchId: branch.id,
      timestamp: this.clock.now(),
      limit,
    });
    return {
      status: "budget-exhausted",
      runId: branch.runId,
      branchId: branch.id,
      limit,
      resumable: true,
    };
  }

  private async completedModelCall(
    runId: string,
    safePointId: string,
  ): Promise<ModelCall> {
    const call = (await this.contextEngine.getRunGraph(runId)).modelCalls.find(
      (candidate) => candidate.completionSafePointId === safePointId,
    );
    if (call === undefined) {
      throw new TypeError(
        `Completed Model Call for Safe Point '${safePointId}' was not found.`,
      );
    }
    return call;
  }

  private async emit(event: AgentRuntimeEvent): Promise<void> {
    if (this.eventSink === undefined) return;
    try {
      await this.eventSink.emit(event);
    } catch {
      // Observability is deliberately outside the Context/Branch decision path.
    }
  }
}

function sharedCoordinator(engine: ContextEngine): AgentRunCoordinator {
  let coordinator = coordinatorsByEngine.get(engine);
  if (coordinator === undefined) {
    coordinator = new AgentRunCoordinator();
    coordinatorsByEngine.set(engine, coordinator);
  }
  return coordinator;
}

function interrupted(
  branch: ExecutionBranch,
  error: SerializedRuntimeError,
  resumable: boolean,
): AgentRunResult {
  return {
    status: "interrupted",
    runId: branch.runId,
    branchId: branch.id,
    error,
    resumable,
  };
}

function cancelled(branch: ExecutionBranch, reason: string): AgentRunResult {
  return {
    status: "cancelled",
    runId: branch.runId,
    branchId: branch.id,
    reason,
  };
}

function isResumable(branch: ExecutionBranch): boolean {
  return branch.state.kind !== "model-streaming";
}

function abortReason(signal: AbortSignal | undefined, error?: unknown): string {
  const signalReason = signal?.reason as unknown;
  return serializeRuntimeError(signalReason ?? error ?? "Aborted").message;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** Selects only stable primitive fields; arbitrary error details and stacks are dropped. */
export function serializeRuntimeError(error: unknown): SerializedRuntimeError {
  if (error instanceof Error) {
    const code =
      error instanceof ContextEngineError
        ? error.code
        : stringProperty(error, "code");
    return {
      name: error.name || "Error",
      message: error.message,
      ...(code === undefined ? {} : { code }),
    };
  }
  if (typeof error === "object" && error !== null) {
    const name = stringProperty(error, "name") ?? "Error";
    const message = stringProperty(error, "message") ?? safeString(error);
    const code = stringProperty(error, "code");
    return { name, message, ...(code === undefined ? {} : { code }) };
  }
  return { name: "Error", message: safeString(error) };
}

function stringProperty(value: object, property: string): string | undefined {
  try {
    const candidate = (value as Record<string, unknown>)[property];
    return typeof candidate === "string" ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function safeString(value: unknown): string {
  try {
    return String(value);
  } catch {
    return "Unknown error";
  }
}
