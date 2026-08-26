import type {
  ContextBlockId,
  ContextRevisionId,
  ExecutionBranchId,
  ModelCallId,
  PrefixSquashId,
  RunId,
  SafePointId,
  ToolCallId,
  TurnId,
} from "./ids.js";
import type { SafePoint } from "./steer.js";

/** Persistence-safe error details for failed execution states. */
export interface SerializedError {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
}

/** Opaque physical optimization hint; it never determines logical context ancestry. */
export type ProviderContinuation = Readonly<Record<string, unknown>>;

/** One execution attempt for a user-semantic turn. */
export interface Run {
  readonly id: RunId;
  readonly turnId: TurnId;
  readonly rootContextRevisionId: ContextRevisionId;
  readonly status:
    "created" | "running" | "paused" | "completed" | "failed" | "cancelled";
  readonly selectedBranchId: ExecutionBranchId | null;
  readonly cancellationReason: string | null;
  readonly createdAt: number;
  readonly completedAt: number | null;
}

/** Explicit execution cursor state. Only RunExecutor is allowed to advance it. */
export type RunExecutionState =
  | { readonly kind: "ready-for-model" }
  | { readonly kind: "model-streaming"; readonly modelCallId: ModelCallId }
  | {
      readonly kind: "model-output-committed";
      readonly modelCallId: ModelCallId;
    }
  | { readonly kind: "tool-pending"; readonly callIds: readonly ToolCallId[] }
  | { readonly kind: "tool-running"; readonly callId: ToolCallId }
  | { readonly kind: "tool-result-committed"; readonly callId: ToolCallId }
  | { readonly kind: "paused"; readonly reason: string }
  | { readonly kind: "completed" }
  | { readonly kind: "failed"; readonly error: SerializedError };

/** Orthogonal lifecycle of a retained computation path. */
export type ExecutionBranchDisposition =
  | { readonly kind: "active" }
  | {
      readonly kind: "superseded-by-squash";
      readonly squashId: PrefixSquashId;
      readonly resultBranchId: ExecutionBranchId;
    };

/** A computation path whose context cursor may fork independently of the Turn tree. */
export interface ExecutionBranch {
  readonly id: ExecutionBranchId;
  readonly runId: RunId;
  readonly contextRevisionId: ContextRevisionId;
  readonly state: RunExecutionState;
  readonly disposition: ExecutionBranchDisposition;
  readonly parentBranchId: ExecutionBranchId | null;
  readonly forkReason:
    | "run-root"
    | "alternative-tool-observation"
    | "alternative-model-output"
    | "prefix-squash"
    | "manual";
  readonly createdAt: number;
}

/** Audit record proving the exact Context Revision consumed by one provider call. */
export interface ModelCall {
  readonly id: ModelCallId;
  readonly runId: RunId;
  readonly branchId: ExecutionBranchId;
  readonly inputContextRevisionId: ContextRevisionId;
  readonly outputBlockIds: readonly ContextBlockId[];
  readonly status: "started" | "completed" | "failed" | "cancelled";
  readonly provider: string;
  readonly providerContinuation: ProviderContinuation | null;
  readonly deliveredReminderIds: readonly string[];
  readonly outputSignature: string | null;
  readonly failure: SerializedError | null;
  readonly cancellationReason: string | null;
  readonly outputContextRevisionId: ContextRevisionId | null;
  readonly completionSafePointId: SafePointId | null;
  readonly startedAt: number;
  readonly completedAt: number | null;
}

/** Events accepted by the exhaustive execution state transition function. */
export type RunEvent =
  | { readonly kind: "prepare-model-call" }
  | { readonly kind: "model-started"; readonly modelCallId: ModelCallId }
  | {
      readonly kind: "model-output-committed";
      readonly modelCallId: ModelCallId;
      readonly toolCallIds: readonly ToolCallId[];
    }
  | { readonly kind: "tool-started"; readonly callId: ToolCallId }
  | { readonly kind: "tool-result-committed"; readonly callId: ToolCallId }
  | { readonly kind: "steer-queued"; readonly steerId: string }
  | { readonly kind: "steer-applied"; readonly steerId: string }
  | { readonly kind: "branch-paused"; readonly reason: string }
  | { readonly kind: "branch-completed" }
  | { readonly kind: "branch-failed"; readonly error: SerializedError };

/** Persisted audit event for explicit run/branch selection. */
export interface SelectionAuditEvent {
  readonly id: string;
  readonly kind: "run-selected" | "branch-selected";
  readonly ownerId: string;
  readonly selectedId: string;
  readonly previousSelectedId: string | null;
  readonly createdAt: number;
}

/** Read model returned by the facade for execution graph inspection. */
export interface RunGraphView {
  readonly run: Run;
  readonly branches: readonly ExecutionBranch[];
  readonly modelCalls: readonly ModelCall[];
  readonly safePoints: readonly SafePoint[];
  readonly selectionEvents: readonly SelectionAuditEvent[];
}
