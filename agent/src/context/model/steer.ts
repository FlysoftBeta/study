import type {
  ContextRevisionId,
  ExecutionBranchId,
  RunId,
  SafePointId,
  SteerId,
} from "./ids.js";

/** User correction queued immediately but inserted only at a safe execution boundary. */
export interface Steer {
  readonly id: SteerId;
  readonly runId: RunId;
  readonly targetBranchId: ExecutionBranchId;
  readonly content: string;
  readonly status: "queued" | "applied" | "cancelled";
  readonly receivedAt: number;
  readonly appliedAt: number | null;
  readonly appliedAtSafePointId: SafePointId | null;
}

/** Durable proof that context and external side effects were consistent at a boundary. */
export interface SafePoint {
  readonly id: SafePointId;
  readonly runId: RunId;
  readonly branchId: ExecutionBranchId;
  readonly contextRevisionId: ContextRevisionId;
  readonly kind:
    | "before-model-call"
    | "after-model-output"
    | "after-tool-result"
    | "after-compaction"
    | "paused";
  readonly createdAt: number;
}
