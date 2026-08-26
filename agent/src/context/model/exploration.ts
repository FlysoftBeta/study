import type {
  ContextRevisionId,
  ExecutionBranchId,
  ExplorationClosureId,
  ExplorationScopeId,
  ModelCallId,
  PrefixCheckpointId,
  PrefixSquashId,
  RunId,
  ToolCallId,
} from "./ids.js";

/** Actor that opened or closed an Exploration Scope. */
export type ExplorationActor =
  | { readonly kind: "manual" }
  | {
      /** Conservative Runtime closure used when final output leaves a Scope open. */
      readonly kind: "runtime-policy";
      readonly reason: "final-output-with-active-scope";
    }
  | {
      readonly kind: "control-tool";
      readonly modelCallId: ModelCallId;
      readonly toolCallId: ToolCallId;
    };

/** Immutable opening record; active state is derived from absence of a Closure. */
export interface ExplorationScope {
  readonly id: ExplorationScopeId;
  readonly runId: RunId;
  readonly ownerBranchId: ExecutionBranchId;
  readonly checkpointId: PrefixCheckpointId;
  readonly goal: string;
  readonly openedBy: ExplorationActor;
  readonly openedAt: number;
}

/** Immutable resolution of an Exploration Scope. */
export interface ExplorationClosure {
  readonly id: ExplorationClosureId;
  readonly scopeId: ExplorationScopeId;
  readonly sourceBranchId: ExecutionBranchId;
  readonly sourceHeadRevisionId: ContextRevisionId;
  readonly disposition: "keep" | "squash" | "abandon";
  readonly retainedSummary: string | null;
  readonly squashRecordId: PrefixSquashId | null;
  readonly resultBranchId: ExecutionBranchId;
  readonly resultRevisionId: ContextRevisionId;
  readonly closedBy: ExplorationActor;
  readonly closedAt: number;
}
