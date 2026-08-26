import { randomUUID } from "node:crypto";
import type { ContextCapacityPolicy } from "../../context/capacity/context-capacity-policy.js";
import { ContextEngineError } from "../../context/errors.js";
import type { ContextEngine } from "../../context/facade/context-engine.js";
import type {
  ExecutionBranch,
  ModelCall,
} from "../../context/model/execution.js";
import type { ToolCallBlock } from "../../context/model/block.js";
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
import {
  EXPLORATION_CONTROL_TOOL_DEFINITIONS,
  isExplorationControlTool,
} from "../control/exploration-control-definitions.js";
import type { CompactionSummaryGenerator } from "../maintenance/compaction-summary-generator.js";
import type { ToolRegistry } from "../tool/tool-registry.js";
import {
  ToolExecutor,
  type ToolExecutorOutcome,
} from "../tool/tool-executor.js";
import {
  AgentRunCoordinator,
  type AgentRunLease,
} from "./agent-run-coordinator.js";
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
  readonly contextControl?: {
    readonly exploration: "disabled" | "enabled";
  };
  readonly contextMaintenance?: {
    readonly policy: ContextCapacityPolicy;
    readonly summaryGenerator: CompactionSummaryGenerator;
  };
}

/** Starts or resumes one already-created Execution Branch. */
export interface RunBranchInput {
  readonly branchId: ExecutionBranchId;
  readonly signal?: AbortSignal;
  readonly budget?: Partial<ExecutionBudget>;
}

const coordinatorsByEngine = new WeakMap<ContextEngine, AgentRunCoordinator>();

type MaintenanceLoopResult =
  | {
      readonly kind: "ready";
      readonly branch: ExecutionBranch;
      readonly maintenanceCalls: number;
      readonly maintenancePasses: number;
      readonly maintenanceSequence: number;
    }
  | {
      readonly kind: "stopped";
      readonly result: AgentRunResult;
      readonly maintenanceCalls: number;
      readonly maintenancePasses: number;
      readonly maintenanceSequence: number;
    };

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
  private readonly explorationControlEnabled: boolean;
  private readonly providerTools:
    ReturnType<ToolRegistry["providerDefinitions"]> | undefined;
  private readonly contextMaintenance:
    AgentRuntimeOptions["contextMaintenance"] | undefined;

  public constructor(options: AgentRuntimeOptions) {
    this.contextEngine = options.contextEngine;
    this.eventSink = options.eventSink;
    this.clock = options.clock ?? new SystemClock();
    this.coordinator = sharedCoordinator(options.contextEngine);
    this.toolExecutor = new ToolExecutor(options.contextEngine, options.tools);
    this.explorationControlEnabled =
      options.contextControl?.exploration === "enabled";
    const ordinaryTools = options.tools.providerDefinitions();
    const controlTools = this.explorationControlEnabled
      ? EXPLORATION_CONTROL_TOOL_DEFINITIONS
      : [];
    const providerTools = [...ordinaryTools, ...controlTools].sort(
      (left, right) =>
        left.name.localeCompare(right.name) ||
        left.toolRevision.localeCompare(right.toolRevision),
    );
    this.providerTools = providerTools.length === 0 ? undefined : providerTools;
    this.contextMaintenance = options.contextMaintenance;
  }

  /**
   * Drives one Branch until final output or an explicit stopping boundary.
   * Context/domain/provider failures are classified in AgentRunResult; unexpected
   * programming and Store adapter failures reject the Promise for explicit recovery.
   */
  public async runBranch(input: RunBranchInput): Promise<AgentRunResult> {
    const initial = await this.contextEngine.getBranch(input.branchId);
    if (initial.disposition.kind === "superseded-by-squash") {
      const result: AgentRunResult = {
        status: "superseded",
        runId: initial.runId,
        branchId: initial.id,
        resultBranchId: initial.disposition.resultBranchId,
        squashId: initial.disposition.squashId,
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
    const lease = this.coordinator.tryAcquire(input.branchId);
    if (lease === undefined) {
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
      const result = await this.runOwned(initial, input, lease);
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
      lease.release();
    }
  }

  private async runOwned(
    initial: ExecutionBranch,
    input: RunBranchInput,
    lease: AgentRunLease,
  ): Promise<AgentRunResult> {
    const budget = resolveExecutionBudget(input.budget);
    const startedAt = this.clock.now();
    let modelCalls = 0;
    let toolCalls = 0;
    let maintenanceCalls = 0;
    let maintenancePasses = 0;
    let maintenanceSequence = 0;
    let hardGateReentries = 0;
    const invocationId = randomUUID();
    let currentBranchId = initial.id;

    for (;;) {
      const branch = await this.contextEngine.getBranch(currentBranchId);
      if (branch.disposition.kind === "superseded-by-squash") {
        return {
          status: "superseded",
          runId: branch.runId,
          branchId: branch.id,
          resultBranchId: branch.disposition.resultBranchId,
          squashId: branch.disposition.squashId,
        };
      }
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
          return this.completeCommittedBranch(
            branch,
            modelCalls,
            toolCalls,
            maintenanceCalls,
            lease,
          );

        case "ready-for-model":
        case "tool-result-committed": {
          if (input.signal?.aborted === true) {
            return cancelled(branch, abortReason(input.signal));
          }
          let modelBranch = branch;
          if (this.contextMaintenance !== undefined) {
            const maintenance = await this.runMaintenanceLoop({
              branch,
              ...(input.signal === undefined ? {} : { signal: input.signal }),
              budget,
              startedAt,
              modelCalls,
              toolCalls,
              maintenanceCalls,
              maintenancePasses,
              maintenanceSequence,
              invocationId,
            });
            maintenanceCalls = maintenance.maintenanceCalls;
            maintenancePasses = maintenance.maintenancePasses;
            maintenanceSequence = maintenance.maintenanceSequence;
            if (maintenance.kind === "stopped") return maintenance.result;
            modelBranch = maintenance.branch;
          }
          const limit = this.budgetLimit(
            budget,
            startedAt,
            modelCalls,
            toolCalls,
            maintenanceCalls,
            "model-call",
          );
          if (limit !== null) return this.budgetResult(modelBranch, limit);

          let prepared: Awaited<ReturnType<ContextEngine["prepareModelCall"]>>;
          try {
            prepared = await this.contextEngine.prepareModelCall(
              modelBranch.id,
              {
                createExplorationCheckpoint: this.explorationControlEnabled,
                ...(this.contextMaintenance === undefined
                  ? {}
                  : { capacityPolicy: this.contextMaintenance.policy }),
              },
            );
          } catch (error) {
            if (error instanceof ContextEngineError) {
              const current = await this.contextEngine.getBranch(
                modelBranch.id,
              );
              if (
                error.code === "CONTEXT_CAPACITY_EXCEEDED" &&
                this.contextMaintenance !== undefined
              ) {
                if (hardGateReentries < 1) {
                  hardGateReentries += 1;
                  continue;
                }
                return this.capacityBlockedResult(
                  current,
                  "hard-limit-after-interventions",
                  numericDetail(error.details, "measuredUnits"),
                  numericDetail(error.details, "maxInputUnits"),
                );
              }
              return interrupted(
                current,
                serializeRuntimeError(error),
                isResumable(current),
              );
            }
            throw error;
          }
          hardGateReentries = 0;
          if (prepared.contextMeasurement !== undefined) {
            await this.emit({
              kind: "context-measured",
              runId: modelBranch.runId,
              branchId: modelBranch.id,
              timestamp: this.clock.now(),
              revisionId: prepared.modelCall.inputContextRevisionId,
              measurement: prepared.contextMeasurement,
            });
          }
          await this.emit({
            kind: "model-call-started",
            runId: modelBranch.runId,
            branchId: modelBranch.id,
            timestamp: this.clock.now(),
            modelCallId: prepared.modelCall.id,
          });
          modelCalls += 1;

          let committed: Awaited<ReturnType<ContextEngine["runModelCall"]>>;
          try {
            committed = await this.contextEngine.runPreparedModelCall(
              prepared.modelCall.id,
              input.signal,
              this.providerTools,
            );
          } catch (error) {
            const failedCall = (
              await this.contextEngine.getRunGraph(branch.runId)
            ).modelCalls.find((call) => call.id === prepared.modelCall.id);
            const serialized = serializeRuntimeError(error);
            await this.emit({
              kind: "model-call-failed",
              runId: modelBranch.runId,
              branchId: modelBranch.id,
              timestamp: this.clock.now(),
              modelCallId: prepared.modelCall.id,
              error: serialized,
            });
            if (isAborted(input.signal) || failedCall?.status === "cancelled") {
              return cancelled(
                modelBranch,
                failedCall?.cancellationReason ??
                  abortReason(input.signal, error),
              );
            }
            if (
              failedCall?.status === "failed" ||
              error instanceof ContextEngineError
            ) {
              const current = await this.contextEngine.getBranch(
                modelBranch.id,
              );
              return interrupted(current, serialized, isResumable(current));
            }
            throw error;
          }

          const completedCall = await this.completedModelCall(
            modelBranch.runId,
            committed.safePoint.id,
          );
          await this.emit({
            kind: "model-call-completed",
            runId: modelBranch.runId,
            branchId: modelBranch.id,
            timestamp: this.clock.now(),
            modelCallId: completedCall.id,
          });
          if (isAborted(input.signal)) {
            return cancelled(modelBranch, abortReason(input.signal));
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
            maintenanceCalls,
            "tool-call",
          );
          if (limit !== null) return this.budgetResult(branch, limit);
          toolCalls += 1;
          const currentCall = await this.findCurrentToolCall(branch, callId);
          if (currentCall.toolName.startsWith("context.")) {
            let control: Awaited<
              ReturnType<ContextEngine["executeExplorationControl"]>
            >;
            try {
              control = await this.contextEngine.executeExplorationControl({
                branchId: branch.id,
                callId,
                requestId: controlRequestId(branch.runId, branch.id, callId),
                enabled:
                  this.explorationControlEnabled &&
                  isExplorationControlTool(currentCall.toolName),
              });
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
            if (control.kind === "opened") {
              await this.emit({
                kind: "exploration-opened",
                runId: branch.runId,
                branchId: branch.id,
                timestamp: this.clock.now(),
                scopeId: control.scopeId,
              });
            } else if (control.kind === "kept") {
              await this.emit({
                kind: "exploration-kept",
                runId: branch.runId,
                branchId: branch.id,
                timestamp: this.clock.now(),
                closureId: control.closureId,
              });
            } else if (control.kind === "rejected") {
              await this.emit({
                kind: "context-control-rejected",
                runId: branch.runId,
                branchId: branch.id,
                timestamp: this.clock.now(),
                callId,
                observationId: control.observationId,
                errorCode: control.errorCode,
              });
            } else {
              await this.emit({
                kind: "exploration-squashed",
                runId: branch.runId,
                branchId: branch.id,
                timestamp: this.clock.now(),
                closureId: control.closureId,
                resultBranchId: control.resultBranch.id,
              });
              if (!lease.tryTransfer(control.resultBranch.id)) {
                return {
                  status: "branch-handoff-conflict",
                  runId: branch.runId,
                  branchId: branch.id,
                  sourceBranchId: branch.id,
                  resultBranchId: control.resultBranch.id,
                  resumable: true,
                };
              }
              currentBranchId = control.resultBranch.id;
              await this.emit({
                kind: "runtime-branch-switched",
                runId: branch.runId,
                branchId: branch.id,
                timestamp: this.clock.now(),
                sourceBranchId: branch.id,
                resultBranchId: control.resultBranch.id,
              });
            }
            break;
          }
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
          const currentCall = await this.findCurrentToolCall(
            branch,
            branch.state.callId,
          );
          if (currentCall.toolName.startsWith("context.")) {
            return interrupted(
              branch,
              {
                name: "ContextControlRecoveryError",
                message:
                  "Context control operations commit atomically and cannot be resumed from tool-running.",
                code: "CONTEXT_CONTROL_RECOVERY_REQUIRED",
              },
              false,
            );
          }
          const limit = this.budgetLimit(
            budget,
            startedAt,
            modelCalls,
            toolCalls,
            maintenanceCalls,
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

  private async runMaintenanceLoop(input: {
    readonly branch: ExecutionBranch;
    readonly signal?: AbortSignal;
    readonly budget: ExecutionBudget;
    readonly startedAt: number;
    readonly modelCalls: number;
    readonly toolCalls: number;
    readonly maintenanceCalls: number;
    readonly maintenancePasses: number;
    readonly maintenanceSequence: number;
    readonly invocationId: string;
  }): Promise<MaintenanceLoopResult> {
    const configuration = this.contextMaintenance;
    if (configuration === undefined) {
      return {
        kind: "ready",
        branch: input.branch,
        maintenanceCalls: input.maintenanceCalls,
        maintenancePasses: input.maintenancePasses,
        maintenanceSequence: input.maintenanceSequence,
      };
    }
    let branch = input.branch;
    let maintenanceCalls = input.maintenanceCalls;
    let maintenancePasses = input.maintenancePasses;
    let maintenanceSequence = input.maintenanceSequence;
    for (;;) {
      if (isAborted(input.signal)) {
        return stopped(
          cancelled(branch, abortReason(input.signal)),
          maintenanceCalls,
          maintenancePasses,
          maintenanceSequence,
        );
      }
      maintenanceSequence += 1;
      let decision: Awaited<
        ReturnType<ContextEngine["beginContextMaintenance"]>
      >;
      try {
        decision = await this.contextEngine.beginContextMaintenance({
          branchId: branch.id,
          policy: configuration.policy,
          requestId: `runtime-maintenance:${input.invocationId}:${maintenanceSequence}`,
        });
      } catch (error) {
        if (error instanceof ContextEngineError) {
          const current = await this.contextEngine.getBranch(branch.id);
          return stopped(
            interrupted(
              current,
              serializeRuntimeError(error),
              isResumable(current),
            ),
            maintenanceCalls,
            maintenancePasses,
            maintenanceSequence,
          );
        }
        throw error;
      }
      await this.emit({
        kind: "context-measured",
        runId: branch.runId,
        branchId: branch.id,
        timestamp: this.clock.now(),
        revisionId: decision.attempt.sourceRevisionId,
        measurement: decision.measurement,
      });
      if (decision.kind === "not-needed") {
        return {
          kind: "ready",
          branch: await this.contextEngine.getBranch(branch.id),
          maintenanceCalls,
          maintenancePasses,
          maintenanceSequence,
        };
      }
      if (decision.kind === "blocked") {
        return stopped(
          await this.capacityBlockedResult(
            branch,
            decision.reason,
            decision.measurement.totalUnits,
            configuration.policy.maxInputUnits,
          ),
          maintenanceCalls,
          maintenancePasses,
          maintenanceSequence,
        );
      }
      if (input.signal?.aborted === true) {
        await this.contextEngine.cancelContextMaintenance({
          attemptId: decision.attempt.id,
          reason: "RUNTIME_ABORTED_BEFORE_GENERATION",
        });
        return stopped(
          cancelled(branch, abortReason(input.signal)),
          maintenanceCalls,
          maintenancePasses,
          maintenanceSequence,
        );
      }
      if (
        maintenancePasses >=
        configuration.policy.maxCompactionPassesPerRunBranchInvocation
      ) {
        await this.contextEngine.cancelContextMaintenance({
          attemptId: decision.attempt.id,
          reason: "MAINTENANCE_PASS_LIMIT_REACHED_BEFORE_GENERATION",
        });
        return stopped(
          await this.capacityBlockedResult(
            branch,
            "max-compaction-passes",
            decision.measurement.totalUnits,
            configuration.policy.maxInputUnits,
          ),
          maintenanceCalls,
          maintenancePasses,
          maintenanceSequence,
        );
      }
      const limit = this.budgetLimit(
        input.budget,
        input.startedAt,
        input.modelCalls,
        input.toolCalls,
        maintenanceCalls,
        "maintenance-call",
      );
      if (limit !== null) {
        await this.contextEngine.cancelContextMaintenance({
          attemptId: decision.attempt.id,
          reason: "MAINTENANCE_BUDGET_EXHAUSTED_BEFORE_GENERATION",
        });
        return stopped(
          await this.budgetResult(branch, limit),
          maintenanceCalls,
          maintenancePasses,
          maintenanceSequence,
        );
      }
      await this.emit({
        kind: "context-maintenance-planned",
        runId: branch.runId,
        branchId: branch.id,
        timestamp: this.clock.now(),
        attemptId: decision.attempt.id,
      });
      maintenanceCalls += 1;
      let generated: { readonly content: string };
      try {
        generated = await configuration.summaryGenerator.generate({
          attemptId: decision.attempt.id,
          source: decision.source,
          targetUnits: decision.targetUnits,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
      } catch (error) {
        const serialized = isAborted(input.signal)
          ? {
              name: "AbortError",
              message: abortReason(input.signal, error),
              code: "CANCELLED",
            }
          : serializeRuntimeError(error);
        await this.contextEngine.failContextMaintenance({
          attemptId: decision.attempt.id,
          error: serialized,
        });
        await this.emit({
          kind: "context-maintenance-failed",
          runId: branch.runId,
          branchId: branch.id,
          timestamp: this.clock.now(),
          attemptId: decision.attempt.id,
          error: serialized,
        });
        const current = await this.contextEngine.getBranch(branch.id);
        return stopped(
          isAborted(input.signal)
            ? cancelled(current, serialized.message)
            : interrupted(current, serialized, true),
          maintenanceCalls,
          maintenancePasses,
          maintenanceSequence,
        );
      }
      let committed: Awaited<
        ReturnType<ContextEngine["commitContextMaintenance"]>
      >;
      try {
        committed = await this.contextEngine.commitContextMaintenance({
          attemptId: decision.attempt.id,
          summary: generated.content,
          generatorIdentity: configuration.summaryGenerator.identity,
        });
      } catch (error) {
        if (error instanceof ContextEngineError) {
          const serialized = serializeRuntimeError(error);
          await this.contextEngine.failContextMaintenance({
            attemptId: decision.attempt.id,
            error: serialized,
          });
          await this.emit({
            kind: "context-maintenance-failed",
            runId: branch.runId,
            branchId: branch.id,
            timestamp: this.clock.now(),
            attemptId: decision.attempt.id,
            error: serialized,
          });
          const current = await this.contextEngine.getBranch(branch.id);
          return stopped(
            interrupted(current, serialized, isResumable(current)),
            maintenanceCalls,
            maintenancePasses,
            maintenanceSequence,
          );
        }
        throw error;
      }
      maintenancePasses += 1;
      branch = committed.branch;
      await this.emit({
        kind: "context-maintenance-completed",
        runId: branch.runId,
        branchId: branch.id,
        timestamp: this.clock.now(),
        attemptId: decision.attempt.id,
        resultRevisionId: committed.compactionRevision.id,
      });
    }
  }

  private async completeCommittedBranch(
    branch: ExecutionBranch,
    modelCalls: number,
    toolCalls: number,
    maintenanceCalls: number,
    lease: AgentRunLease,
  ): Promise<AgentRunResult> {
    let targetBranch = branch;
    let completedBranch: ExecutionBranch;
    try {
      const activeScope = await this.contextEngine.getActiveExplorationScope(
        branch.id,
      );
      if (activeScope !== null) {
        const closure =
          await this.contextEngine.keepExplorationScopeForFinalOutput({
            scopeId: activeScope.id,
            sourceBranchId: branch.id,
            requestId: `runtime-policy-final-output:${activeScope.id}`,
          });
        targetBranch = await this.contextEngine.getBranch(
          closure.resultBranchId,
        );
        if (
          targetBranch.id !== branch.id &&
          !lease.tryTransfer(targetBranch.id)
        ) {
          return {
            status: "branch-handoff-conflict",
            runId: branch.runId,
            branchId: branch.id,
            sourceBranchId: branch.id,
            resultBranchId: targetBranch.id,
            resumable: true,
          };
        }
        await this.emit({
          kind: "exploration-kept",
          runId: branch.runId,
          branchId: branch.id,
          timestamp: this.clock.now(),
          closureId: closure.id,
        });
      }
      completedBranch = await this.contextEngine.completeBranch(
        targetBranch.id,
      );
    } catch (error) {
      if (error instanceof ContextEngineError) {
        const current = await this.contextEngine.getBranch(targetBranch.id);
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
      maintenanceCalls,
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

  private async findCurrentToolCall(
    branch: ExecutionBranch,
    callId: string,
  ): Promise<ToolCallBlock> {
    const revision = await this.contextEngine.getContextRevision(
      branch.contextRevisionId,
    );
    const matches = (
      await Promise.all(
        revision.blockIds.map((blockId) =>
          this.contextEngine.getBlock(blockId),
        ),
      )
    ).filter(
      (block): block is ToolCallBlock =>
        block.kind === "tool-call" && block.callId === callId,
    );
    const call = matches[0];
    if (call === undefined || matches.length !== 1) {
      throw new TypeError(
        `Branch '${branch.id}' does not contain exactly one Tool Call '${callId}'.`,
      );
    }
    return call;
  }

  private budgetLimit(
    budget: ExecutionBudget,
    startedAt: number,
    modelCalls: number,
    toolCalls: number,
    maintenanceCalls: number,
    nextOperation: "model-call" | "tool-call" | "maintenance-call",
  ): ExecutionBudgetLimit | null {
    return checkExecutionBudget({
      budget,
      modelCalls,
      toolCalls,
      maintenanceCalls,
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

  private async capacityBlockedResult(
    branch: ExecutionBranch,
    reason: string,
    measuredUnits: number,
    maxInputUnits: number,
  ): Promise<AgentRunResult> {
    await this.emit({
      kind: "context-capacity-blocked",
      runId: branch.runId,
      branchId: branch.id,
      timestamp: this.clock.now(),
      reason,
      measuredUnits,
      maxInputUnits,
    });
    return {
      status: "context-capacity-blocked",
      runId: branch.runId,
      branchId: branch.id,
      reason,
      measuredUnits,
      maxInputUnits,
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

function stopped(
  result: AgentRunResult,
  maintenanceCalls: number,
  maintenancePasses: number,
  maintenanceSequence: number,
): MaintenanceLoopResult {
  return {
    kind: "stopped",
    result,
    maintenanceCalls,
    maintenancePasses,
    maintenanceSequence,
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

function numericDetail(
  details: Readonly<Record<string, unknown>>,
  key: string,
): number {
  const value = details[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function controlRequestId(
  runId: string,
  branchId: string,
  callId: string,
): string {
  return `context-control:${runId.length}:${runId}:${branchId.length}:${branchId}:${callId.length}:${callId}`;
}
