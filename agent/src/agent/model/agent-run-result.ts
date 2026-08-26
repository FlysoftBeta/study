import type {
  ContextRevisionId,
  ExecutionBranchId,
  PrefixSquashId,
  RunId,
} from "../../context/model/ids.js";

/** Persistence-safe failure returned at a recoverable Runtime boundary. */
export interface SerializedRuntimeError {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
}

/** Every intentional way one invocation of AgentRuntime.runBranch can stop. */
export type AgentRunResult =
  | {
      readonly status: "superseded";
      readonly runId: RunId;
      readonly branchId: ExecutionBranchId;
      readonly resultBranchId: ExecutionBranchId;
      readonly squashId: PrefixSquashId;
    }
  | {
      readonly status: "completed";
      readonly runId: RunId;
      readonly branchId: ExecutionBranchId;
      readonly finalContextRevisionId: ContextRevisionId;
      readonly modelCalls: number;
      readonly toolCalls: number;
      readonly maintenanceCalls: number;
    }
  | {
      readonly status: "branch-handoff-conflict";
      readonly runId: RunId;
      readonly sourceBranchId: ExecutionBranchId;
      readonly resultBranchId: ExecutionBranchId;
      readonly branchId: ExecutionBranchId;
      readonly resumable: true;
    }
  | {
      readonly status: "context-capacity-blocked";
      readonly runId: RunId;
      readonly branchId: ExecutionBranchId;
      readonly reason: string;
      readonly measuredUnits: number;
      readonly maxInputUnits: number;
      readonly resumable: true;
    }
  | {
      readonly status: "cancelled";
      readonly runId: RunId;
      readonly branchId: ExecutionBranchId;
      readonly reason: string;
    }
  | {
      readonly status: "budget-exhausted";
      readonly runId: RunId;
      readonly branchId: ExecutionBranchId;
      readonly limit:
        "model-calls" | "tool-calls" | "maintenance-calls" | "elapsed-time";
      readonly resumable: true;
    }
  | {
      readonly status: "interrupted";
      readonly runId: RunId;
      readonly branchId: ExecutionBranchId;
      readonly error: SerializedRuntimeError;
      readonly resumable: boolean;
    }
  | {
      readonly status: "already-terminal";
      readonly runId: RunId;
      readonly branchId: ExecutionBranchId;
      readonly branchState: "completed" | "failed";
    }
  | {
      readonly status: "already-running";
      readonly runId: RunId;
      readonly branchId: ExecutionBranchId;
      readonly resumable: true;
    };
