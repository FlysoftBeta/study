import type {
  ExecutionBranchId,
  RunId,
  ToolCallId,
} from "../../context/model/ids.js";
import type { ToolEffectClassification } from "../../context/model/tool-observation.js";

/** Persistence-safe Tool failure. Error instances, stacks, and arbitrary fields are excluded. */
export interface SerializedToolError {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
}

/** Explicit input available to a Tool implementation; ContextStore access is intentionally absent. */
export interface ToolExecutionInput {
  readonly arguments: unknown;
  readonly runId: RunId;
  readonly branchId: ExecutionBranchId;
  readonly callId: ToolCallId;
  /** Stable across retries of the same Run/Branch/Call identity. */
  readonly idempotencyKey: string;
  readonly signal?: AbortSignal;
}

/** A complete, non-streaming Tool outcome. */
export type ToolExecutionResult =
  | { readonly kind: "success"; readonly content: unknown }
  | { readonly kind: "error"; readonly error: SerializedToolError }
  | { readonly kind: "cancelled"; readonly reason: string };

/**
 * Provider-neutral Tool port. The first Runtime version deliberately excludes
 * non-idempotent side effects because restart recovery can repeat an execution.
 */
export interface ToolDefinition {
  readonly name: string;
  readonly revision: string;
  readonly retryMode: ToolEffectClassification;
  readonly description?: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  execute(input: ToolExecutionInput): Promise<ToolExecutionResult>;
}

/** Stable metadata returned by ToolRegistry.list without exposing executable code. */
export interface ToolDescriptor {
  readonly name: string;
  readonly revision: string;
  readonly retryMode: ToolDefinition["retryMode"];
}
