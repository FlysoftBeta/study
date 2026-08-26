import { ToolProtocolError } from "../../context/errors.js";
import type { ContextEngine } from "../../context/facade/context-engine.js";
import type { ToolCallBlock } from "../../context/model/block.js";
import type {
  ExecutionBranchId,
  ObservationId,
  ToolCallId,
} from "../../context/model/ids.js";
import type { ToolBindingEffect } from "../../context/model/tool-binding.js";
import type {
  SerializedToolError,
  ToolExecutionResult,
} from "../model/tool.js";
import type { ToolRegistry } from "./tool-registry.js";

export const EXPLORATION_TOOL_NOT_READ_ONLY =
  "EXPLORATION_TOOL_NOT_READ_ONLY" as const;

/** Complete outcome after a Tool Observation has been durably bound to its Call. */
export type ToolExecutorOutcome =
  | {
      readonly kind: "success";
      readonly callId: ToolCallId;
      readonly observationId: ObservationId;
    }
  | {
      readonly kind: "error";
      readonly callId: ToolCallId;
      readonly observationId: ObservationId;
      readonly error: SerializedToolError;
    }
  | {
      readonly kind: "cancelled";
      readonly callId: ToolCallId;
      readonly observationId: ObservationId;
      readonly reason: string;
    };

/**
 * Converts one pending/running Tool Call into exactly one bound Observation.
 * Tool code receives no ContextEngine or Store reference, and every retry uses
 * the same deterministic idempotency key.
 */
export class ToolExecutor {
  public constructor(
    private readonly contextEngine: ContextEngine,
    private readonly tools: ToolRegistry,
  ) {}

  public async execute(input: {
    readonly branchId: ExecutionBranchId;
    readonly callId: ToolCallId;
    readonly state: "pending" | "running";
    readonly signal?: AbortSignal;
  }): Promise<ToolExecutorOutcome> {
    const { branch, call } = await this.findCurrentCall(
      input.branchId,
      input.callId,
    );
    if (input.state === "pending") {
      await this.contextEngine.startTool(branch.id, call.callId);
    } else if (
      branch.state.kind !== "tool-running" ||
      branch.state.callId !== call.callId
    ) {
      throw new ToolProtocolError(
        "Tool recovery requires the Branch to reference the running Call.",
        { branchId: branch.id, callId: call.callId },
      );
    }

    const definition = this.tools.resolve(call.toolName, call.toolRevision);
    if (definition === undefined) {
      const error: SerializedToolError = {
        name: "ToolUnavailableError",
        message: `Tool '${call.toolName}' at revision '${call.toolRevision}' is not registered.`,
        code: "TOOL_UNAVAILABLE",
      };
      const observationId = await this.recordAndCommit({
        branchId: branch.id,
        call,
        content: error,
        resultKind: "error",
        provenance: {
          kind: "synthetic",
          reason: "exact Tool name/revision is unavailable",
        },
        bindingEffect: {
          kind: "unknown",
          reason: "exact-tool-definition-unavailable",
        },
      });
      return { kind: "error", callId: call.callId, observationId, error };
    }

    const activeScope = await this.contextEngine.getActiveExplorationScope(
      branch.id,
    );
    if (activeScope !== null && definition.retryMode !== "read-only") {
      const error: SerializedToolError = {
        name: "ExplorationToolPolicyError",
        code: EXPLORATION_TOOL_NOT_READ_ONLY,
        message: `Tool '${call.toolName}' is not read-only and cannot execute inside an active Exploration Scope. Close or abandon the Scope before invoking it.`,
      };
      const observationId = await this.recordAndCommit({
        branchId: branch.id,
        call,
        content: error,
        resultKind: "error",
        provenance:
          input.state === "pending"
            ? {
                kind: "policy-blocked",
                toolName: call.toolName,
                toolRevision: call.toolRevision,
                effectClassification: definition.retryMode,
                policyCode: EXPLORATION_TOOL_NOT_READ_ONLY,
              }
            : {
                kind: "synthetic",
                reason:
                  "active Exploration recovered an indeterminate tool-running Call; the handler was not re-entered",
              },
        bindingEffect:
          input.state === "pending"
            ? {
                kind: "policy-blocked",
                policyCode: EXPLORATION_TOOL_NOT_READ_ONLY,
              }
            : {
                kind: "unknown",
                reason: "recovered-indeterminate-tool-running-call",
              },
      });
      return { kind: "error", callId: call.callId, observationId, error };
    }

    const idempotencyKey = toolIdempotencyKey(
      branch.runId,
      branch.id,
      call.callId,
    );
    const result = await executeSafely(
      () =>
        definition.execute({
          arguments: structuredClone(call.arguments),
          runId: branch.runId,
          branchId: branch.id,
          callId: call.callId,
          idempotencyKey,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        }),
      input.signal,
    );
    const executionProvenance = {
      kind: "executed" as const,
      toolName: call.toolName,
      toolRevision: call.toolRevision,
      executionId: idempotencyKey,
      effectClassification: definition.retryMode,
    };
    const executedBinding: ToolBindingEffect = {
      kind: "executed",
      classification: definition.retryMode,
      executionId: idempotencyKey,
    };

    switch (result.kind) {
      case "success": {
        const observationId = await this.recordAndCommit({
          branchId: branch.id,
          call,
          content: result.content,
          resultKind: "success",
          provenance: executionProvenance,
          bindingEffect: executedBinding,
        });
        return { kind: "success", callId: call.callId, observationId };
      }
      case "error": {
        const observationId = await this.recordAndCommit({
          branchId: branch.id,
          call,
          content: result.error,
          resultKind: "error",
          provenance: executionProvenance,
          bindingEffect: executedBinding,
        });
        return {
          kind: "error",
          callId: call.callId,
          observationId,
          error: result.error,
        };
      }
      case "cancelled": {
        const observationId = await this.recordAndCommit({
          branchId: branch.id,
          call,
          content: { cancelled: true, reason: result.reason },
          resultKind: "cancelled",
          provenance: executionProvenance,
          bindingEffect: executedBinding,
        });
        return {
          kind: "cancelled",
          callId: call.callId,
          observationId,
          reason: result.reason,
        };
      }
    }
  }

  private async findCurrentCall(
    branchId: ExecutionBranchId,
    callId: ToolCallId,
  ): Promise<{
    readonly branch: Awaited<ReturnType<ContextEngine["getBranch"]>>;
    readonly call: ToolCallBlock;
  }> {
    const branch = await this.contextEngine.getBranch(branchId);
    const revision = await this.contextEngine.getContextRevision(
      branch.contextRevisionId,
    );
    const blocks = await Promise.all(
      revision.blockIds.map((id) => this.contextEngine.getBlock(id)),
    );
    const calls = blocks.filter(
      (block): block is ToolCallBlock =>
        block.kind === "tool-call" && block.callId === callId,
    );
    const call = calls[0];
    if (call === undefined || calls.length !== 1) {
      throw new ToolProtocolError(
        "The current Branch Context must contain exactly one requested Tool Call.",
        { branchId, revisionId: revision.id, callId, matches: calls.length },
      );
    }
    return { branch, call };
  }

  private async recordAndCommit(input: {
    readonly branchId: ExecutionBranchId;
    readonly call: ToolCallBlock;
    readonly content: unknown;
    readonly resultKind: "success" | "error" | "cancelled";
    readonly provenance: Parameters<
      ContextEngine["recordToolObservation"]
    >[0]["provenance"];
    readonly bindingEffect: ToolBindingEffect;
  }): Promise<ObservationId> {
    const observation = await this.contextEngine.recordToolObservation({
      toolName: input.call.toolName,
      arguments: input.call.arguments,
      toolRevision: input.call.toolRevision,
      ...(input.call.environmentIdentity === undefined
        ? {}
        : { environmentIdentity: input.call.environmentIdentity }),
      content: input.content,
      resultKind: input.resultKind,
      provenance: input.provenance,
    });
    await this.contextEngine.commitToolObservation({
      branchId: input.branchId,
      callId: input.call.callId,
      observationId: observation.id,
      bindingEffect: input.bindingEffect,
    });
    return observation.id;
  }
}

/** Stable across process restarts and deliberately contains all three domain identities. */
export function toolIdempotencyKey(
  runId: string,
  branchId: string,
  callId: string,
): string {
  return `agent-tool:${runId.length}:${runId}:${branchId.length}:${branchId}:${callId.length}:${callId}`;
}

async function executeSafely(
  execute: () => Promise<unknown>,
  signal: AbortSignal | undefined,
): Promise<ToolExecutionResult> {
  let result: unknown;
  try {
    result = await execute();
  } catch (error) {
    if (signal?.aborted === true || isAbortError(error)) {
      return { kind: "cancelled", reason: cancellationReason(error, signal) };
    }
    return { kind: "error", error: serializeToolError(error) };
  }

  if (typeof result !== "object" || result === null || !("kind" in result)) {
    return invalidToolResult();
  }
  if (result.kind === "success" && "content" in result) {
    try {
      return { kind: "success", content: jsonSafeClone(result.content) };
    } catch (error) {
      return {
        kind: "error",
        error: {
          name: "ToolResultSerializationError",
          message: serializeToolError(error).message,
          code: "TOOL_RESULT_NOT_SERIALIZABLE",
        },
      };
    }
  }
  if (result.kind === "error" && "error" in result) {
    return { kind: "error", error: serializeToolError(result.error) };
  }
  if (result.kind === "cancelled" && "reason" in result) {
    return {
      kind: "cancelled",
      reason:
        typeof result.reason === "string"
          ? result.reason
          : "Tool execution was cancelled.",
    };
  }
  return invalidToolResult();
}

function invalidToolResult(): ToolExecutionResult {
  return {
    kind: "error",
    error: {
      name: "ToolContractError",
      message: "Tool returned an unsupported result shape.",
      code: "INVALID_TOOL_RESULT",
    },
  };
}

/** Selects only stable string fields and never retains an Error object or stack. */
export function serializeToolError(error: unknown): SerializedToolError {
  if (error instanceof Error) {
    const code = safeStringProperty(error, "code");
    return {
      name: error.name || "Error",
      message: error.message,
      ...(code === undefined ? {} : { code }),
    };
  }
  if (typeof error === "object" && error !== null) {
    const name = safeStringProperty(error, "name") ?? "Error";
    const message = safeStringProperty(error, "message") ?? safeString(error);
    const code = safeStringProperty(error, "code");
    return { name, message, ...(code === undefined ? {} : { code }) };
  }
  return { name: "Error", message: safeString(error) };
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof error === "object" &&
      error !== null &&
      safeStringProperty(error, "name") === "AbortError")
  );
}

function cancellationReason(
  error: unknown,
  signal: AbortSignal | undefined,
): string {
  const signalReason = signal?.reason as unknown;
  const source: unknown = signalReason ?? error;
  const serialized = serializeToolError(source);
  return serialized.message || "Tool execution was cancelled.";
}

function safeStringProperty(
  value: object,
  property: string,
): string | undefined {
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

function jsonSafeClone(value: unknown, ancestors = new Set<object>()): unknown {
  if (value === null) return null;
  if (
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (typeof value !== "object") {
    throw new TypeError(`Tool content contains unsupported ${typeof value}.`);
  }
  if (ancestors.has(value)) {
    throw new TypeError("Tool content contains a cyclic reference.");
  }
  ancestors.add(value);
  let cloned: unknown;
  if (Array.isArray(value)) {
    cloned = value.map((item) => jsonSafeClone(item, ancestors));
  } else {
    const prototype = Object.getPrototypeOf(value) as unknown;
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("Tool content must contain only plain JSON objects.");
    }
    const object: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const candidate = (value as Record<string, unknown>)[key];
      if (candidate !== undefined) {
        object[key] = jsonSafeClone(candidate, ancestors);
      }
    }
    cloned = object;
  }
  ancestors.delete(value);
  return cloned;
}
