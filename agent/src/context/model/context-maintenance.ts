import type { ContextCapacityPolicy } from "../capacity/context-capacity-policy.js";
import type { CompactionBlockedReason } from "../capacity/compaction-planner.js";
import type { ContextMeasurement } from "../capacity/context-sizer.js";
import type { ContextRange } from "./context-revision.js";
import type { SerializedError } from "./execution.js";
import type {
  ContextBlockId,
  ContextMaintenanceAttemptId,
  ContextRevisionId,
  ExecutionBranchId,
  RunId,
} from "./ids.js";

/** Stable reasons used when Runtime deliberately stops before generator invocation. */
export type ContextMaintenanceCancellationReason =
  | "MAINTENANCE_BUDGET_EXHAUSTED_BEFORE_GENERATION"
  | "MAINTENANCE_PASS_LIMIT_REACHED_BEFORE_GENERATION"
  | "RUNTIME_ABORTED_BEFORE_GENERATION";

/** Immutable first phase of one automatic Context maintenance decision. */
export interface ContextMaintenanceAttempt {
  readonly id: ContextMaintenanceAttemptId;
  readonly requestId: string;
  readonly runId: RunId;
  readonly branchId: ExecutionBranchId;
  readonly sourceRevisionId: ContextRevisionId;
  readonly policy: ContextCapacityPolicy;
  readonly measurement: ContextMeasurement;
  readonly plan:
    | { readonly kind: "not-needed" }
    | { readonly kind: "blocked"; readonly reason: CompactionBlockedReason }
    | {
        readonly kind: "compaction";
        readonly range: ContextRange;
        readonly sourceBlockIds: readonly ContextBlockId[];
      };
  readonly createdAt: number;
}

/** Sole immutable terminal record for a Maintenance Attempt. */
export interface ContextMaintenanceCompletion {
  readonly attemptId: ContextMaintenanceAttemptId;
  readonly status: "completed" | "failed" | "cancelled";
  readonly generatorIdentity: string | null;
  readonly summaryBlockId: ContextBlockId | null;
  readonly resultRevisionId: ContextRevisionId | null;
  readonly failure: SerializedError | null;
  readonly completedAt: number;
}
