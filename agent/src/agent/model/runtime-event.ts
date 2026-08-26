import type {
  ContextRevisionId,
  ExecutionBranchId,
  ModelCallId,
  ObservationId,
  ExplorationClosureId,
  ExplorationScopeId,
  RunId,
  ToolCallId,
} from "../../context/model/ids.js";
import type { ContextMeasurement } from "../../context/capacity/context-sizer.js";
import type {
  AgentRunResult,
  SerializedRuntimeError,
} from "./agent-run-result.js";

interface RuntimeEventBase {
  readonly runId: RunId;
  readonly branchId: ExecutionBranchId;
  readonly timestamp: number;
}

/** Observability-only Runtime event; no event is written into model Context. */
export type AgentRuntimeEvent =
  | (RuntimeEventBase & { readonly kind: "runtime-started" })
  | (RuntimeEventBase & {
      readonly kind: "model-call-started";
      readonly modelCallId: ModelCallId;
    })
  | (RuntimeEventBase & {
      readonly kind: "model-call-completed";
      readonly modelCallId: ModelCallId;
    })
  | (RuntimeEventBase & {
      readonly kind: "model-call-failed";
      readonly modelCallId?: ModelCallId;
      readonly error: SerializedRuntimeError;
    })
  | (RuntimeEventBase & {
      readonly kind: "tool-started";
      readonly callId: ToolCallId;
    })
  | (RuntimeEventBase & {
      readonly kind: "tool-completed";
      readonly callId: ToolCallId;
      readonly observationId: ObservationId;
    })
  | (RuntimeEventBase & {
      readonly kind: "tool-failed";
      readonly callId: ToolCallId;
      readonly observationId: ObservationId;
      readonly error: SerializedRuntimeError;
    })
  | (RuntimeEventBase & {
      readonly kind: "budget-exhausted";
      readonly limit:
        "model-calls" | "tool-calls" | "maintenance-calls" | "elapsed-time";
    })
  | (RuntimeEventBase & {
      readonly kind: "context-measured";
      readonly revisionId: ContextRevisionId;
      readonly measurement: ContextMeasurement;
    })
  | (RuntimeEventBase & {
      readonly kind: "context-maintenance-planned";
      readonly attemptId: string;
    })
  | (RuntimeEventBase & {
      readonly kind: "context-maintenance-completed";
      readonly attemptId: string;
      readonly resultRevisionId: ContextRevisionId;
    })
  | (RuntimeEventBase & {
      readonly kind: "context-maintenance-failed";
      readonly attemptId: string;
      readonly error: SerializedRuntimeError;
    })
  | (RuntimeEventBase & {
      readonly kind: "context-capacity-blocked";
      readonly reason: string;
      readonly measuredUnits: number;
      readonly maxInputUnits: number;
    })
  | (RuntimeEventBase & {
      readonly kind: "exploration-opened";
      readonly scopeId: ExplorationScopeId;
    })
  | (RuntimeEventBase & {
      readonly kind: "exploration-kept";
      readonly closureId: ExplorationClosureId;
    })
  | (RuntimeEventBase & {
      readonly kind: "exploration-squashed";
      readonly closureId: ExplorationClosureId;
      readonly resultBranchId: ExecutionBranchId;
    })
  | (RuntimeEventBase & {
      readonly kind: "runtime-branch-switched";
      readonly sourceBranchId: ExecutionBranchId;
      readonly resultBranchId: ExecutionBranchId;
    })
  | (RuntimeEventBase & {
      readonly kind: "context-control-rejected";
      readonly callId: ToolCallId;
      readonly observationId: ObservationId;
      readonly errorCode: string;
    })
  | (RuntimeEventBase & {
      readonly kind: "branch-completed";
      readonly contextRevisionId: ContextRevisionId;
    })
  | (RuntimeEventBase & {
      readonly kind: "runtime-stopped";
      readonly status: AgentRunResult["status"];
    });

/** A passive sink. Runtime ignores sink failures after giving it each event. */
export interface AgentRuntimeEventSink {
  emit(event: AgentRuntimeEvent): void | Promise<void>;
}
