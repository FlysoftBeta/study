import type {
  ContextRevisionId,
  ExecutionBranchId,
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
      readonly status: "completed";
      readonly runId: RunId;
      readonly branchId: ExecutionBranchId;
      readonly finalContextRevisionId: ContextRevisionId;
      readonly modelCalls: number;
      readonly toolCalls: number;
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
      readonly limit: "model-calls" | "tool-calls" | "elapsed-time";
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
