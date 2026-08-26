import type { ObservationId, RunId, ToolCallId } from "./ids.js";

/** Persisted effect classification used to audit whether discarded work was read-only. */
export type ToolEffectClassification = "read-only" | "idempotent";

/**
 * Reusable outcome observed from a tool request, separate from any call binding.
 * `provenance` records how this result record was first produced. Whether a later
 * Tool Call executed a handler is `ToolBindingEffect` on the Tool Result Block,
 * not a permanent property of this Observation.
 */
export interface ToolObservation {
  readonly id: ObservationId;
  readonly requestFingerprint: string;
  readonly content: unknown;
  readonly resultKind: "success" | "error" | "cancelled";
  readonly provenance:
    | {
        readonly kind: "executed";
        readonly toolName: string;
        readonly toolRevision: string;
        readonly executionId: string;
        /** Absent only on legacy records, which Exploration squash must treat as unknown. */
        readonly effectClassification?: ToolEffectClassification;
      }
    | {
        /** Proves the handler was not entered for this exact Tool identity. */
        readonly kind: "policy-blocked";
        readonly toolName: string;
        readonly toolRevision: string;
        readonly effectClassification: ToolEffectClassification;
        readonly policyCode: "EXPLORATION_TOOL_NOT_READ_ONLY";
      }
    | {
        readonly kind: "replayed";
        readonly sourceRunId: RunId;
        readonly sourceCallId: ToolCallId;
      }
    | { readonly kind: "synthetic"; readonly reason: string }
    | {
        readonly kind: "context-control";
        readonly toolName: string;
        readonly toolRevision: string;
        readonly environmentIdentity: "context-engine";
      };
  readonly createdAt: number;
}

/** Public input for recording an observation and its compatibility fingerprint. */
export interface NewToolObservation {
  readonly toolName: string;
  readonly arguments: unknown;
  readonly toolRevision: string;
  readonly environmentIdentity?: string;
  readonly content: unknown;
  readonly resultKind: "success" | "error" | "cancelled";
  readonly provenance: ToolObservation["provenance"];
}
