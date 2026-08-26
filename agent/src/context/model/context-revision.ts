import type {
  ContextBlockId,
  ContextRevisionId,
  ExecutionBranchId,
  ObservationId,
  PrefixCheckpointId,
  ToolCallId,
} from "./ids.js";

/** Stable semantic positions; persisted operations never depend on array offsets. */
export type ContextAnchor =
  | { readonly kind: "head" }
  | { readonly kind: "tail" }
  | { readonly kind: "before"; readonly blockId: ContextBlockId }
  | { readonly kind: "after"; readonly blockId: ContextBlockId }
  | {
      readonly kind: "slot";
      readonly name:
        | "after-system-instructions"
        | "before-current-user-input"
        | "before-next-model-output";
    };

/** Inclusive range between two stable block identifiers. */
export interface ContextRange {
  readonly fromBlockId: ContextBlockId;
  readonly throughBlockId: ContextBlockId;
}

/** A new logical path derived from a checkpoint Prefix, never from the source head. */
export type PrefixSquashOperation = {
  readonly kind: "prefix-squash";
  readonly checkpointId: PrefixCheckpointId;
  readonly sourceBranchId: ExecutionBranchId;
  readonly sourceHeadRevisionId: ContextRevisionId;
  readonly mode: "discard" | "summary";
  readonly summaryBlockId: ContextBlockId | null;
};

/** Auditable operation that produced an immutable context revision. */
export type ContextOperation =
  | { readonly kind: "initial" }
  | {
      readonly kind: "append";
      readonly insertedBlockIds: readonly ContextBlockId[];
    }
  | {
      readonly kind: "insert";
      readonly anchor: ContextAnchor;
      readonly insertedBlockIds: readonly ContextBlockId[];
    }
  | {
      readonly kind: "replace";
      readonly range: ContextRange;
      readonly removedBlockIds: readonly ContextBlockId[];
      readonly insertedBlockIds: readonly ContextBlockId[];
    }
  | {
      readonly kind: "compaction";
      readonly range: ContextRange;
      readonly removedBlockIds: readonly ContextBlockId[];
      readonly summaryBlockId: ContextBlockId;
    }
  | {
      readonly kind: "expire-injection";
      readonly removedBlockIds: readonly ContextBlockId[];
    }
  | {
      readonly kind: "bind-tool-observation";
      readonly callId: ToolCallId;
      readonly observationId: ObservationId;
      readonly toolResultBlockId: ContextBlockId;
    }
  | PrefixSquashOperation;

/** A complete, immutable snapshot of the exact logical model input sequence. */
export interface ContextRevision {
  readonly id: ContextRevisionId;
  readonly parentRevisionId: ContextRevisionId | null;
  readonly blockIds: readonly ContextBlockId[];
  readonly operation: ContextOperation;
  readonly createdAt: number;
}
