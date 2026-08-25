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
