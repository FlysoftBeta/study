/** Base class for machine-classifiable Context Engine failures. */
export class ContextEngineError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
    public readonly details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** Requested Context Revision does not exist. */
export class ContextNotFoundError extends ContextEngineError {
  public constructor(id: string) {
    super("CONTEXT_NOT_FOUND", `Context revision '${id}' was not found.`, {
      id,
    });
  }
}

/** Referenced Context Block does not exist. */
export class BlockNotFoundError extends ContextEngineError {
  public constructor(id: string) {
    super("BLOCK_NOT_FOUND", `Context block '${id}' was not found.`, { id });
  }
}

/** Referenced non-Context entity does not exist. */
export class EntityNotFoundError extends ContextEngineError {
  public constructor(entity: string, id: string) {
    super("ENTITY_NOT_FOUND", `${entity} '${id}' was not found.`, {
      entity,
      id,
    });
  }
}

/** Stable anchor is absent or ambiguous in the base Revision. */
export class AnchorResolutionError extends ContextEngineError {
  public constructor(
    message: string,
    details: Readonly<Record<string, unknown>>,
  ) {
    super("ANCHOR_RESOLUTION_FAILED", message, details);
  }
}

/** Inclusive range has a missing, ambiguous, or reversed endpoint. */
export class InvalidContextRangeError extends ContextEngineError {
  public constructor(
    message: string,
    details: Readonly<Record<string, unknown>>,
  ) {
    super("INVALID_CONTEXT_RANGE", message, details);
  }
}

/** Candidate domain state violates a Context Engine invariant. */
export class ContextInvariantError extends ContextEngineError {
  public constructor(
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super("CONTEXT_INVARIANT_VIOLATION", message, details);
  }
}

/** Tool Call/Result ordering or cardinality is invalid. */
export class ToolProtocolError extends ContextEngineError {
  public constructor(
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super("TOOL_PROTOCOL_ERROR", message, details);
  }
}

/** Non-synthetic Observation fingerprint differs from its target Tool Call. */
export class ObservationMismatchError extends ContextEngineError {
  public constructor(callId: string, expected: string, actual: string) {
    super(
      "OBSERVATION_MISMATCH",
      `Observation is incompatible with tool call '${callId}'.`,
      {
        callId,
        expected,
        actual,
      },
    );
  }
}

/** Provider returned a value that cannot be committed as a complete Model Output. */
export class ProviderOutputValidationError extends ContextEngineError {
  public constructor(
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super("INVALID_PROVIDER_OUTPUT", message, details);
  }
}

/** Steer application was requested outside a safe execution boundary. */
export class UnsafeSteerApplicationError extends ContextEngineError {
  public constructor(branchId: string, state: string) {
    super(
      "UNSAFE_STEER_APPLICATION",
      `A steer cannot be applied to branch '${branchId}' in ${state}.`,
      {
        branchId,
        state,
      },
    );
  }
}

/** Exhaustive Run state machine rejected an event. */
export class InvalidRunStateTransitionError extends ContextEngineError {
  public constructor(state: string, event: string) {
    super(
      "INVALID_RUN_STATE_TRANSITION",
      `Run state '${state}' does not accept event '${event}'.`,
      {
        state,
        event,
      },
    );
  }
}

/** Publicly typed behavior is intentionally unavailable in this version. */
export class UnsupportedOperationError extends ContextEngineError {
  public constructor(operation: string) {
    super(
      "UNSUPPORTED_OPERATION",
      `Operation '${operation}' is not supported by this version.`,
      {
        operation,
      },
    );
  }
}

/** Concurrent, duplicate, or conflicting persistent write was rejected. */
export class StoreConflictError extends ContextEngineError {
  public constructor(entity: string, id: string, reason: string) {
    super("STORE_CONFLICT", `Cannot write ${entity} '${id}': ${reason}.`, {
      entity,
      id,
      reason,
    });
  }
}

/** Revision parent links are malformed or do not prove the requested ancestry. */
export class RevisionLineageError extends ContextEngineError {
  public constructor(
    reason:
      | "missing-revision"
      | "cycle"
      | "not-ancestor"
      | "unknown-operation"
      | "missing-block",
    details: Readonly<Record<string, unknown>>,
  ) {
    super(
      "REVISION_LINEAGE_ERROR",
      `Context Revision lineage validation failed: ${reason}.`,
      { reason, ...details },
    );
  }
}

/**
 * A Branch cannot become completed or failed while it still owns an unclosed
 * Exploration Scope. ContextEngine does not choose keep/squash/abandon.
 */
export class ActiveExplorationScopePreventsBranchTerminalError extends ContextEngineError {
  public constructor(input: {
    readonly branchId: string;
    readonly scopeId: string;
    readonly transition: "completion" | "failure";
  }) {
    super(
      input.transition === "completion"
        ? "ACTIVE_EXPLORATION_SCOPE_PREVENTS_BRANCH_COMPLETION"
        : "ACTIVE_EXPLORATION_SCOPE_PREVENTS_BRANCH_FAILURE",
      `Branch '${input.branchId}' cannot become ${input.transition === "completion" ? "completed" : "failed"} while Exploration Scope '${input.scopeId}' is active.`,
      { branchId: input.branchId, scopeId: input.scopeId },
    );
  }
}

/** A suffix contains intervention or authority state that v1 cannot retain safely. */
export class PrefixSquashRetentionPolicyError extends ContextEngineError {
  public constructor(input: {
    readonly offendingRevisionIds: readonly string[];
    readonly offendingBlockIds: readonly string[];
    readonly offendingKinds: readonly string[];
  }) {
    super(
      "PREFIX_SQUASH_REQUIRES_RETENTION_POLICY",
      "Prefix Squash cannot silently discard intervention or high-authority state.",
      input,
    );
  }
}

/** An owner Branch already has an unclosed first-version Exploration Scope. */
export class ExplorationScopeAlreadyActiveError extends ContextEngineError {
  public constructor(branchId: string, scopeId: string) {
    super(
      "EXPLORATION_SCOPE_ALREADY_ACTIVE",
      `Branch '${branchId}' already has an active Exploration Scope.`,
      { branchId, scopeId },
    );
  }
}

/** No active Exploration Scope can resolve the requested close operation. */
export class ExplorationScopeNotActiveError extends ContextEngineError {
  public constructor(branchId: string) {
    super(
      "EXPLORATION_SCOPE_NOT_ACTIVE",
      `Branch '${branchId}' has no active Exploration Scope.`,
      { branchId },
    );
  }
}

/** An immutable Closure already resolved the Exploration Scope. */
export class ExplorationScopeClosedError extends ContextEngineError {
  public constructor(scopeId: string) {
    super(
      "EXPLORATION_SCOPE_CLOSED",
      `Exploration Scope '${scopeId}' is already closed.`,
      { scopeId },
    );
  }
}

/** Persisted Tool evidence cannot prove that an Exploration suffix was read-only. */
export class ExplorationSquashEffectsUnverifiedError extends ContextEngineError {
  public constructor(details: Readonly<Record<string, unknown>>) {
    super(
      "EXPLORATION_SQUASH_EFFECTS_UNVERIFIED",
      "Exploration squash was rejected because its persisted Tool execution evidence does not prove a read-only suffix.",
      details,
    );
  }
}

/** A model-issued Context control Tool Call did not match its exact schema. */
export class InvalidContextControlArgumentsError extends ContextEngineError {
  public constructor(message: string) {
    super("INVALID_CONTEXT_CONTROL_ARGUMENTS", message);
  }
}

/** Business Tools cannot occupy the Runtime-owned Context namespace. */
export class ReservedToolNameError extends ContextEngineError {
  public constructor(name: string) {
    super(
      "RESERVED_TOOL_NAME",
      `Tool name '${name}' is reserved for Context control.`,
      { name },
    );
  }
}

/** Capacity Policy contains an unsafe or contradictory numeric relationship. */
export class InvalidContextCapacityPolicyError extends ContextEngineError {
  public constructor(
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super("INVALID_CONTEXT_CAPACITY_POLICY", message, details);
  }
}

/** The exact provider input exceeds the configured hard Context limit. */
export class ContextCapacityExceededError extends ContextEngineError {
  public constructor(details: {
    readonly revisionId: string;
    readonly measuredUnits: number;
    readonly maxInputUnits: number;
    readonly reservedOutputUnits: number;
    readonly reservedInterventionUnits: number;
    readonly sizerId: string;
  }) {
    super(
      "CONTEXT_CAPACITY_EXCEEDED",
      "The exact provider input exceeds the configured Context capacity.",
      details,
    );
  }
}

/** No legal automatic Compaction range can satisfy maintenance policy. */
export class ContextMaintenanceBlockedError extends ContextEngineError {
  public constructor(
    reason: string,
    details: Readonly<Record<string, unknown>>,
  ) {
    super(
      "CONTEXT_MAINTENANCE_BLOCKED",
      `Context maintenance is blocked: ${reason}.`,
      { reason, ...details },
    );
  }
}

/** A two-stage Maintenance summary targets an outdated Branch Revision. */
export class ContextMaintenanceStaleError extends ContextEngineError {
  public constructor(attemptId: string, branchId: string) {
    super(
      "CONTEXT_MAINTENANCE_STALE",
      "Context maintenance source Revision is stale.",
      { attemptId, branchId },
    );
  }
}
