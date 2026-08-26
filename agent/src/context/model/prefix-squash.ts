import type { ContextRevision } from "./context-revision.js";
import type { ExecutionBranch } from "./execution.js";
import type {
  ContextBlockId,
  ContextRevisionId,
  ExecutionBranchId,
  PrefixCheckpointId,
  PrefixSquashId,
  RunId,
} from "./ids.js";

/** Maximum UTF-8 size of low-authority residue accepted by Prefix Squash. */
export const MAX_EXPLORATION_SUMMARY_BYTES = 32 * 1024;

/** Explains why a stable Prefix was retained. */
export type PrefixCheckpointOrigin =
  | { readonly kind: "manual" }
  | {
      readonly kind: "model-input-candidate";
      readonly branchId: ExecutionBranchId;
      readonly contextRevisionId: ContextRevisionId;
    };

/** Immutable proof of a closed, stable Context Prefix on one Branch. */
export interface PrefixCheckpoint {
  readonly id: PrefixCheckpointId;
  readonly runId: RunId;
  readonly branchId: ExecutionBranchId;
  readonly contextRevisionId: ContextRevisionId;
  readonly branchStateKind:
    "ready-for-model" | "tool-result-committed" | "model-output-committed";
  /** Absent only on schema v3 checkpoints, where manual origin is implied. */
  readonly origin?: PrefixCheckpointOrigin;
  readonly createdAt: number;
}

/** Immutable audit record connecting an exploration to its Prefix-derived result. */
export interface PrefixSquashRecord {
  readonly id: PrefixSquashId;
  readonly requestId: string;
  readonly runId: RunId;
  readonly checkpointId: PrefixCheckpointId;
  readonly sourceBranchId: ExecutionBranchId;
  readonly sourceHeadRevisionId: ContextRevisionId;
  readonly resultBranchId: ExecutionBranchId;
  readonly resultRevisionId: ContextRevisionId;
  readonly mode: "discard" | "summary";
  readonly summaryBlockId: ContextBlockId | null;
  readonly externalEffectsAssertion: "none-or-read-only";
  readonly createdAt: number;
}

/** Complete read result of one committed Prefix Squash transaction. */
export interface PrefixSquashResult {
  readonly checkpoint: PrefixCheckpoint;
  readonly record: PrefixSquashRecord;
  readonly sourceBranch: ExecutionBranch;
  readonly resultBranch: ExecutionBranch;
  readonly resultRevision: ContextRevision;
}
