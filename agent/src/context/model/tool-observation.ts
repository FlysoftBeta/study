import type { ObservationId, RunId, ToolCallId } from "./ids.js";

/** Reusable outcome observed from a tool request, separate from any call binding. */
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
      }
    | {
        readonly kind: "replayed";
        readonly sourceRunId: RunId;
        readonly sourceCallId: ToolCallId;
      }
    | { readonly kind: "synthetic"; readonly reason: string };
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
