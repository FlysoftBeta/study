import type {
  ContextBlockId,
  ContextRevisionId,
  ExecutionBranchId,
  ModelCallId,
  ObservationId,
  PrefixCheckpointId,
  ReminderId,
  SafePointId,
  SteerId,
  ToolCallId,
  TurnId,
} from "./ids.js";
import type { ToolBindingEffect } from "./tool-binding.js";

/** Shared immutable metadata for every provider-neutral context block. */
export interface BaseBlock {
  readonly id: ContextBlockId;
  readonly createdAt: number;
}

/** Current system-authority configuration instruction. */
export interface SystemInstructionBlock extends BaseBlock {
  readonly kind: "system-instruction";
  readonly content: string;
  readonly origin: {
    readonly kind: "configuration";
    readonly revision: string;
  };
}

/** Current developer-authority configuration instruction. */
export interface DeveloperInstructionBlock extends BaseBlock {
  readonly kind: "developer-instruction";
  readonly content: string;
  readonly origin: {
    readonly kind: "configuration";
    readonly revision: string;
  };
}

/** User-authored input data from a Turn or external source. */
export interface UserMessageBlock extends BaseBlock {
  readonly kind: "user-message";
  readonly content: string;
  readonly origin:
    | { readonly kind: "turn-input"; readonly turnId: TurnId }
    | { readonly kind: "external-input"; readonly source: string };
}

/** Complete assistant text committed by one Model Call. */
export interface AssistantMessageBlock extends BaseBlock {
  readonly kind: "assistant-message";
  readonly content: string;
  readonly origin: {
    readonly kind: "model-call";
    readonly modelCallId: ModelCallId;
  };
}

/** Provider protocol request emitted by one complete Model Call. */
export interface ToolCallBlock extends BaseBlock {
  readonly kind: "tool-call";
  readonly callId: ToolCallId;
  readonly toolName: string;
  readonly arguments: unknown;
  readonly toolRevision: string;
  readonly environmentIdentity?: string;
  readonly origin: {
    readonly kind: "model-call";
    readonly modelCallId: ModelCallId;
  };
}

/**
 * Binding between one Tool Call and a separately stored Observation.
 * `origin.effect` is this Call's execution evidence; it does not travel with
 * the Observation when another Trace reuses the same result.
 */
export interface ToolResultBlock extends BaseBlock {
  readonly kind: "tool-result";
  readonly callId: ToolCallId;
  readonly observationId: ObservationId;
  readonly resultKind: "success" | "error" | "cancelled";
  readonly origin: {
    readonly kind: "tool-binding";
    readonly branchId: ExecutionBranchId;
    readonly effect: ToolBindingEffect;
  };
}

/** Low-authority summary replacing an exact historical Block range. */
export interface HistoricalSummaryBlock extends BaseBlock {
  readonly kind: "historical-summary";
  readonly content: string;
  readonly coveredBlockIds: readonly ContextBlockId[];
  readonly origin: {
    readonly kind: "compaction";
    readonly sourceRevisionId: ContextRevisionId;
    readonly generatorModelCallId: ModelCallId | null;
  };
}

/** Low-authority residue explicitly retained from a superseded exploration. */
export interface ExplorationSummaryBlock extends BaseBlock {
  readonly kind: "exploration-summary";
  readonly content: string;
  readonly origin: {
    readonly kind: "prefix-squash";
    readonly checkpointId: PrefixCheckpointId;
    readonly sourceBranchId: ExecutionBranchId;
    readonly sourceHeadRevisionId: ContextRevisionId;
  };
}

/** Auditable Reminder delivery with explicit logical authority. */
export interface ReminderBlock extends BaseBlock {
  readonly kind: "reminder";
  readonly reminderId: ReminderId;
  readonly authority: "system" | "developer";
  readonly content: string;
  readonly origin: { readonly kind: "reminder-delivery" };
}

/** User Steer inserted at a real, durable Safe Point. */
export interface SteerBlock extends BaseBlock {
  readonly kind: "steer";
  readonly steerId: SteerId;
  readonly content: string;
  readonly origin: {
    readonly kind: "applied-steer";
    readonly safePointId: SafePointId;
  };
}

/** Dynamically supplied state with source version provenance. */
export interface CurrentStateBlock extends BaseBlock {
  readonly kind: "current-state";
  readonly source: string;
  readonly sourceRevision: string;
  readonly content: string;
  readonly origin: { readonly kind: "state-provider" };
}

/** Immutable semantic units compiled into a model-facing linear context. */
export type ContextBlock =
  | SystemInstructionBlock
  | DeveloperInstructionBlock
  | UserMessageBlock
  | AssistantMessageBlock
  | ToolCallBlock
  | ToolResultBlock
  | HistoricalSummaryBlock
  | ExplorationSummaryBlock
  | ReminderBlock
  | SteerBlock
  | CurrentStateBlock;

type WithoutMetadata<T> = T extends BaseBlock
  ? Omit<T, "id" | "createdAt">
  : never;

/** Input shape for creating a new immutable block. */
export type NewContextBlock = WithoutMetadata<ContextBlock>;
