import { createHash } from "node:crypto";
import {
  ExplorationScopeAlreadyActiveError,
  ExplorationScopeNotActiveError,
  ExplorationSquashEffectsUnverifiedError,
  InvalidContextControlArgumentsError,
  PrefixSquashRetentionPolicyError,
  StoreConflictError,
  ToolProtocolError,
} from "../errors.js";
import type { ToolCallBlock } from "../model/block.js";
import type { ExecutionBranch } from "../model/execution.js";
import type { ExplorationClosure } from "../model/exploration.js";
import type {
  Clock,
  ExecutionBranchId,
  ExplorationClosureId,
  ExplorationScopeId,
  IdGenerator,
  ObservationId,
  ToolCallId,
} from "../model/ids.js";
import type { ContextOperationRequest } from "../model/operation-request.js";
import type { SafePoint } from "../model/steer.js";
import type { ContextEditor } from "../revision/context-editor.js";
import type { BranchOperationCoordinator } from "../runtime/branch-operation-coordinator.js";
import { transition } from "../runtime/run-state-machine.js";
import { SteerQueue } from "../runtime/steer-queue.js";
import type {
  ContextStore,
  ContextStoreTx,
  ContextStoreView,
} from "../store/context-store.js";
import {
  canonicalJson,
  requestFingerprint,
} from "../tool/request-fingerprint.js";
import {
  CLOSE_EXPLORATION_TOOL_NAME,
  EXPLORATION_CONTROL_REVISION,
  OPEN_EXPLORATION_TOOL_NAME,
  validateCloseExplorationArguments,
  validateControlRequestId,
  validateOpenExplorationArguments,
} from "./exploration-control-validator.js";
import type { ExplorationService } from "./exploration-service.js";

/** Atomic result of one Runtime-owned Context control Tool Call. */
export type ExplorationControlResult =
  | {
      readonly kind: "opened";
      readonly scopeId: ExplorationScopeId;
      readonly branch: ExecutionBranch;
    }
  | {
      readonly kind: "kept";
      readonly closureId: ExplorationClosureId;
      readonly branch: ExecutionBranch;
    }
  | {
      readonly kind: "squashed";
      readonly closureId: ExplorationClosureId;
      readonly sourceBranchId: ExecutionBranchId;
      readonly resultBranch: ExecutionBranch;
    }
  | {
      readonly kind: "rejected";
      readonly observationId: ObservationId;
      readonly branch: ExecutionBranch;
      readonly errorCode: string;
    };

/** Runtime request for one already-persisted Context control Tool Call. */
export interface ExecuteExplorationControlInput {
  readonly branchId: ExecutionBranchId;
  readonly callId: ToolCallId;
  readonly requestId: string;
  /** Disabled/unknown reserved calls are closed as TOOL_UNAVAILABLE errors. */
  readonly enabled?: boolean;
}

/**
 * Closes provider Tool protocol and applies Exploration state in one Branch
 * transaction. Model mistakes become durable Tool error Observations; stale
 * writes and adapter failures still reject the operation.
 */
export class ExplorationControlService {
  private readonly steerQueue = new SteerQueue();

  public constructor(
    private readonly store: ContextStore,
    private readonly editor: ContextEditor,
    private readonly explorations: ExplorationService,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    private readonly coordinator: BranchOperationCoordinator,
  ) {}

  /** Executes or rejects one reserved Tool Call without invoking ToolRegistry. */
  public async execute(
    input: ExecuteExplorationControlInput,
  ): Promise<ExplorationControlResult> {
    const requestId = validateControlRequestId(input.requestId);
    const normalized = { ...input, requestId };
    return this.coordinator.runExclusive(input.branchId, async () => {
      try {
        return await this.store.transaction(async (tx) =>
          this.executeAccepted(tx, normalized),
        );
      } catch (error) {
        if (!isModelControlRejection(error)) throw error;
        return this.store.transaction(async (tx) =>
          this.executeRejected(tx, normalized, error),
        );
      }
    });
  }

  private executeAccepted(
    tx: ContextStoreTx,
    input: ExecuteExplorationControlInput,
  ): ExplorationControlResult {
    const fingerprint = controlFingerprint(input);
    const prior = tx.getOperationRequest(input.requestId);
    if (prior !== undefined) {
      assertSameControlRequest(prior, fingerprint);
      return this.reconstruct(tx, input.branchId, prior);
    }
    const branch = this.requirePendingBranch(tx, input.branchId, input.callId);
    const call = findCall(tx, branch, input.callId);
    if (input.enabled === false) {
      throw new ControlToolUnavailableError(call.toolName);
    }
    if (
      call.toolRevision !== EXPLORATION_CONTROL_REVISION ||
      (call.toolName !== OPEN_EXPLORATION_TOOL_NAME &&
        call.toolName !== CLOSE_EXPLORATION_TOOL_NAME)
    ) {
      throw new ControlToolUnavailableError(call.toolName);
    }
    if (
      branch.state.kind !== "tool-pending" ||
      branch.state.callIds.length !== 1
    ) {
      throw new InvalidContextControlArgumentsError(
        "Context exploration control must be the sole Tool Call in its batch.",
      );
    }

    if (call.toolName === OPEN_EXPLORATION_TOOL_NAME) {
      const args = validateOpenExplorationArguments(call.arguments);
      const producingCall = tx.getModelCall(call.origin.modelCallId);
      const checkpoint = tx
        .listPrefixCheckpointsByRun(branch.runId)
        .find(
          (candidate) =>
            candidate.branchId === branch.id &&
            candidate.contextRevisionId ===
              producingCall?.inputContextRevisionId &&
            candidate.origin?.kind === "model-input-candidate",
        );
      if (producingCall === undefined || checkpoint === undefined) {
        throw new InvalidContextControlArgumentsError(
          "The producing Model Call has no exact model-input Prefix candidate.",
        );
      }
      if (this.explorations.findActiveInView(tx, branch.id) !== null) {
        const active = this.explorations.findActiveInView(tx, branch.id);
        if (active === null) {
          throw new ToolProtocolError(
            "Active Exploration Scope changed during one transaction.",
          );
        }
        throw new ExplorationScopeAlreadyActiveError(branch.id, active.id);
      }
      const closed = this.closeToolProtocol(tx, branch, call, {
        accepted: true,
        operation: "open",
      });
      const scope = this.explorations.openInTransaction(tx, {
        branchId: closed.branch.id,
        checkpointId: checkpoint.id,
        goal: args.goal,
        requestId: childRequestId(input.requestId, "open"),
        openedBy: {
          kind: "control-tool",
          modelCallId: producingCall.id,
          toolCallId: call.callId,
        },
      });
      tx.insertOperationRequest(
        operationRequest(
          input.requestId,
          fingerprint,
          scope.id,
          this.clock.now(),
        ),
      );
      return { kind: "opened", scopeId: scope.id, branch: closed.branch };
    }

    const args = validateCloseExplorationArguments(call.arguments);
    const active = this.explorations.findActiveInView(tx, branch.id);
    if (active === null) {
      throw new ExplorationScopeNotActiveError(branch.id);
    }
    if (
      args.disposition === "squash" &&
      this.steerQueue.pending(tx.listSteersByBranch(branch.id)).length > 0
    ) {
      throw new InvalidContextControlArgumentsError(
        "A queued Steer must be applied before Exploration squash.",
      );
    }
    const closed = this.closeToolProtocol(tx, branch, call, {
      accepted: true,
      operation: "close",
    });
    const producingCall = tx.getModelCall(call.origin.modelCallId);
    if (producingCall === undefined) {
      throw new ToolProtocolError(
        "Context control Tool Call has no producing Model Call.",
        { callId: call.callId },
      );
    }
    const closure = this.explorations.closeInTransaction(tx, {
      scopeId: active.id,
      sourceBranchId: closed.branch.id,
      disposition: args.disposition,
      ...(args.disposition === "squash"
        ? {
            retainedSummary: args.retainedSummary,
            externalEffectsAssertion: args.externalEffectsAssertion,
          }
        : {}),
      requestId: childRequestId(input.requestId, "close"),
      closedBy: {
        kind: "control-tool",
        modelCallId: producingCall.id,
        toolCallId: call.callId,
      },
    });
    tx.insertOperationRequest(
      operationRequest(
        input.requestId,
        fingerprint,
        closure.id,
        this.clock.now(),
      ),
    );
    return closureResult(tx, closure);
  }

  private executeRejected(
    tx: ContextStoreTx,
    input: ExecuteExplorationControlInput,
    error: ModelControlRejection,
  ): ExplorationControlResult {
    const fingerprint = controlFingerprint(input);
    const prior = tx.getOperationRequest(input.requestId);
    if (prior !== undefined) {
      assertSameControlRequest(prior, fingerprint);
      return this.reconstruct(tx, input.branchId, prior);
    }
    const branch = this.requirePendingBranch(tx, input.branchId, input.callId);
    const call = findCall(tx, branch, input.callId);
    const closed = this.closeToolProtocol(tx, branch, call, {
      accepted: false,
      error: { code: error.code, message: stableControlError(error) },
    });
    tx.insertOperationRequest(
      operationRequest(
        input.requestId,
        fingerprint,
        closed.observationId,
        this.clock.now(),
      ),
    );
    return {
      kind: "rejected",
      observationId: closed.observationId,
      branch: closed.branch,
      errorCode: error.code,
    };
  }

  private closeToolProtocol(
    tx: ContextStoreTx,
    branch: ExecutionBranch,
    call: ToolCallBlock,
    content: unknown,
  ): {
    readonly branch: ExecutionBranch;
    readonly observationId: ObservationId;
  } {
    if (
      branch.state.kind !== "tool-pending" ||
      !branch.state.callIds.includes(call.callId)
    ) {
      throw new ToolProtocolError(
        "Context control execution requires its Call to be pending.",
        { branchId: branch.id, callId: call.callId },
      );
    }
    const observationId = this.ids.next("observation");
    tx.insertObservation({
      id: observationId,
      requestFingerprint: requestFingerprint({
        toolName: call.toolName,
        arguments: call.arguments,
        toolRevision: call.toolRevision,
        environmentIdentity: "context-engine",
      }),
      content: structuredClone(content),
      resultKind:
        typeof content === "object" &&
        content !== null &&
        "accepted" in content &&
        content.accepted === true
          ? "success"
          : "error",
      provenance: {
        kind: "context-control",
        toolName: call.toolName,
        toolRevision: EXPLORATION_CONTROL_REVISION,
        environmentIdentity: "context-engine",
      },
      createdAt: this.clock.now(),
    });
    const revision = this.editor.bindToolObservationInTransaction(tx, {
      baseRevisionId: branch.contextRevisionId,
      branchId: branch.id,
      callId: call.callId,
      observationId,
      bindingEffect: { kind: "context-control" },
    });
    const remaining = branch.state.callIds.filter(
      (callId) => callId !== call.callId,
    );
    let next: ExecutionBranch = {
      ...branch,
      contextRevisionId: revision.id,
      state:
        remaining.length === 0
          ? { kind: "tool-result-committed", callId: call.callId }
          : { kind: "tool-pending", callIds: remaining },
    };
    tx.updateBranch(next);
    const safePoint: SafePoint = {
      id: this.ids.next("safepoint"),
      runId: branch.runId,
      branchId: branch.id,
      contextRevisionId: revision.id,
      kind: "after-tool-result",
      createdAt: this.clock.now(),
    };
    tx.insertSafePoint(safePoint);
    if (next.state.kind !== "tool-pending") {
      for (const steer of this.steerQueue.pending(
        tx.listSteersByBranch(branch.id),
      )) {
        const steerRevision = this.editor.applySteerInTransaction(tx, {
          baseRevisionId: next.contextRevisionId,
          steerId: steer.id,
          safePointId: safePoint.id,
        });
        next = {
          ...next,
          contextRevisionId: steerRevision.id,
          state: transition(next.state, {
            kind: "steer-applied",
            steerId: steer.id,
          }),
        };
        tx.updateBranch(next);
      }
    }
    return { branch: next, observationId };
  }

  private requirePendingBranch(
    view: ContextStoreView,
    branchId: ExecutionBranchId,
    callId: ToolCallId,
  ): ExecutionBranch {
    const branch = view.getBranch(branchId);
    if (branch === undefined) {
      throw new ToolProtocolError("Context control Branch does not exist.", {
        branchId,
      });
    }
    const run = view.getRun(branch.runId);
    if (run?.status !== "running" && run?.status !== "paused") {
      throw new StoreConflictError(
        "run",
        branch.runId,
        "Context control requires an active Run",
      );
    }
    if (
      branch.disposition.kind !== "active" ||
      branch.state.kind !== "tool-pending" ||
      !branch.state.callIds.includes(callId)
    ) {
      throw new StoreConflictError(
        "branch",
        branch.id,
        "Context control Call is no longer pending on an active Branch",
      );
    }
    return branch;
  }

  private reconstruct(
    view: ContextStoreView,
    branchId: ExecutionBranchId,
    request: ContextOperationRequest,
  ): ExplorationControlResult {
    const scope = view.getExplorationScope(request.resultEntityId);
    if (scope !== undefined) {
      const branch = requireBranch(view, scope.ownerBranchId);
      return { kind: "opened", scopeId: scope.id, branch };
    }
    const closure = view
      .listExplorationClosuresByRun(requireBranch(view, branchId).runId)
      .find((candidate) => candidate.id === request.resultEntityId);
    if (closure !== undefined) return closureResult(view, closure);
    const observation = view.getObservation(request.resultEntityId);
    if (observation !== undefined) {
      const content = observation.content;
      const errorCode =
        typeof content === "object" &&
        content !== null &&
        "error" in content &&
        typeof content.error === "object" &&
        content.error !== null &&
        "code" in content.error &&
        typeof content.error.code === "string"
          ? content.error.code
          : "INVALID_CONTEXT_CONTROL_ARGUMENTS";
      return {
        kind: "rejected",
        observationId: observation.id,
        branch: requireBranch(view, branchId),
        errorCode,
      };
    }
    throw new ToolProtocolError(
      "Context control request result entity is missing.",
      { requestId: request.requestId, resultEntityId: request.resultEntityId },
    );
  }
}

type ModelControlRejection =
  | InvalidContextControlArgumentsError
  | ExplorationScopeAlreadyActiveError
  | ExplorationScopeNotActiveError
  | ExplorationSquashEffectsUnverifiedError
  | PrefixSquashRetentionPolicyError
  | ControlToolUnavailableError;

class ControlToolUnavailableError extends Error {
  public readonly code = "TOOL_UNAVAILABLE";

  public constructor(name: string) {
    super(`Context control Tool '${name}' is unavailable.`);
    this.name = "ControlToolUnavailableError";
  }
}

function isModelControlRejection(
  error: unknown,
): error is ModelControlRejection {
  return (
    error instanceof InvalidContextControlArgumentsError ||
    error instanceof ExplorationScopeAlreadyActiveError ||
    error instanceof ExplorationScopeNotActiveError ||
    error instanceof ExplorationSquashEffectsUnverifiedError ||
    error instanceof PrefixSquashRetentionPolicyError ||
    error instanceof ControlToolUnavailableError
  );
}

function stableControlError(error: ModelControlRejection): string {
  if (error instanceof ControlToolUnavailableError) return error.message;
  switch (error.code) {
    case "EXPLORATION_SCOPE_ALREADY_ACTIVE":
      return "An Exploration Scope is already active on this Branch.";
    case "EXPLORATION_SCOPE_NOT_ACTIVE":
      return "No active Exploration Scope exists on this Branch.";
    case "PREFIX_SQUASH_REQUIRES_RETENTION_POLICY":
      return "Exploration squash cannot discard protected intervention state.";
    case "EXPLORATION_SQUASH_EFFECTS_UNVERIFIED":
      return "Exploration squash requires persisted proof that every executed Tool was read-only.";
    default:
      return "Context control arguments are invalid.";
  }
}

function findCall(
  view: ContextStoreView,
  branch: ExecutionBranch,
  callId: ToolCallId,
): ToolCallBlock {
  const revision = view.getRevision(branch.contextRevisionId);
  const calls =
    revision?.blockIds.flatMap((blockId) => {
      const block = view.getBlock(blockId);
      return block?.kind === "tool-call" && block.callId === callId
        ? [block]
        : [];
    }) ?? [];
  if (calls.length !== 1) {
    throw new ToolProtocolError(
      "Context control requires exactly one persisted Tool Call.",
      { branchId: branch.id, callId, matches: calls.length },
    );
  }
  const call = calls[0];
  if (call === undefined) {
    throw new ToolProtocolError("Context control Tool Call disappeared.");
  }
  return call;
}

function closureResult(
  view: ContextStoreView,
  closure: ExplorationClosure,
): ExplorationControlResult {
  if (closure.disposition === "squash") {
    return {
      kind: "squashed",
      closureId: closure.id,
      sourceBranchId: closure.sourceBranchId,
      resultBranch: requireBranch(view, closure.resultBranchId),
    };
  }
  return {
    kind: "kept",
    closureId: closure.id,
    branch: requireBranch(view, closure.resultBranchId),
  };
}

function requireBranch(
  view: ContextStoreView,
  branchId: ExecutionBranchId,
): ExecutionBranch {
  const branch = view.getBranch(branchId);
  if (branch === undefined) {
    throw new ToolProtocolError("Context control result Branch is missing.", {
      branchId,
    });
  }
  return branch;
}

function controlFingerprint(input: ExecuteExplorationControlInput): string {
  return canonicalJson({
    branchId: input.branchId,
    callId: input.callId,
    enabled: input.enabled ?? true,
  });
}

function assertSameControlRequest(
  request: ContextOperationRequest,
  fingerprint: string,
): void {
  if (
    request.operationKind !== "exploration-control" ||
    request.inputFingerprint !== fingerprint
  ) {
    throw new StoreConflictError(
      "operation request",
      request.requestId,
      "requestId is already bound to a different Context control operation",
    );
  }
}

function operationRequest(
  requestId: string,
  inputFingerprint: string,
  resultEntityId: string,
  createdAt: number,
): ContextOperationRequest {
  return {
    requestId,
    operationKind: "exploration-control",
    inputFingerprint,
    resultEntityId,
    createdAt,
  };
}

function childRequestId(
  requestId: string,
  operation: "open" | "close",
): string {
  const digest = createHash("sha256").update(requestId).digest("hex");
  return `exploration-control-${operation}:${digest}`;
}
