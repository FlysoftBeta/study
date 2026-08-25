/** Base class for machine-classifiable Agent Runtime configuration failures. */
export class AgentRuntimeError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
    public readonly details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** A second Tool tried to claim an already registered exact identity. */
export class ToolRegistrationConflictError extends AgentRuntimeError {
  public constructor(name: string, revision: string) {
    super(
      "TOOL_REGISTRATION_CONFLICT",
      `Tool '${name}' at revision '${revision}' is already registered.`,
      { name, revision },
    );
  }
}

/** A Tool definition declared a retry mode this Runtime cannot safely recover. */
export class UnsupportedToolRetryModeError extends AgentRuntimeError {
  public constructor(name: string, revision: string, retryMode: unknown) {
    super(
      "UNSUPPORTED_TOOL_RETRY_MODE",
      `Tool '${name}' at revision '${revision}' uses unsupported retry mode '${String(retryMode)}'.`,
      { name, revision, retryMode },
    );
  }
}

/** A caller supplied a non-finite, negative, or otherwise invalid execution limit. */
export class InvalidExecutionBudgetError extends AgentRuntimeError {
  public constructor(limit: string, value: unknown) {
    super(
      "INVALID_EXECUTION_BUDGET",
      `Execution budget '${limit}' must be a finite non-negative integer.`,
      { limit, value },
    );
  }
}
