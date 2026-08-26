import type { ObservationId, RunId, ToolCallId } from "./ids.js";
import type { ToolEffectClassification } from "./tool-observation.js";

/**
 * Reason written when schema v5 Tool Result bindings are adopted into v6.
 * v5 had no binding-level evidence, so migration must not guess executed/replayed
 * from Observation provenance.
 */
export const LEGACY_V5_TOOL_BINDING_EFFECT_REASON =
  "legacy-schema-v5-binding-has-no-effect-evidence";

/**
 * Reason written when a public commit binds an Observation without saying how
 * this Call obtained it. Fail closed: unknown evidence cannot authorize squash.
 */
export const UNSPECIFIED_COMMIT_TOOL_BINDING_EFFECT_REASON =
  "commit-tool-observation-did-not-supply-binding-effect";

/**
 * How one Tool Call obtained a reusable Observation in this Trace.
 *
 * `ToolObservation.provenance` is a property of the reusable result: where that
 * content first came from. Binding effect is a property of the Call→Observation
 * attachment: whether the current handler ran, was blocked, or merely replayed
 * an existing result. Compaction may hide the Result Block from the live
 * Context, but the immutable Block keeps this evidence.
 */
export type ToolBindingEffect =
  | {
      readonly kind: "executed";
      readonly classification: ToolEffectClassification;
      readonly executionId: string;
    }
  | {
      readonly kind: "replayed";
      readonly sourceObservationId: ObservationId;
      readonly sourceRunId?: RunId;
      readonly sourceCallId?: ToolCallId;
    }
  | {
      readonly kind: "policy-blocked";
      readonly policyCode: "EXPLORATION_TOOL_NOT_READ_ONLY";
    }
  | {
      readonly kind: "context-control";
    }
  | {
      readonly kind: "unknown";
      readonly reason: string;
    };

/** Structural guard used by snapshot validation; never infers a missing effect. */
export function isToolBindingEffect(
  value: unknown,
): value is ToolBindingEffect {
  if (typeof value !== "object" || value === null || !("kind" in value)) {
    return false;
  }
  const effect = value as {
    readonly kind?: unknown;
    readonly classification?: unknown;
    readonly executionId?: unknown;
    readonly sourceObservationId?: unknown;
    readonly sourceRunId?: unknown;
    readonly sourceCallId?: unknown;
    readonly policyCode?: unknown;
    readonly reason?: unknown;
  };
  switch (effect.kind) {
    case "executed":
      return (
        (effect.classification === "read-only" ||
          effect.classification === "idempotent") &&
        typeof effect.executionId === "string" &&
        effect.executionId.length > 0
      );
    case "replayed": {
      if (
        typeof effect.sourceObservationId !== "string" ||
        effect.sourceObservationId.length === 0
      ) {
        return false;
      }
      const hasRun = effect.sourceRunId !== undefined;
      const hasCall = effect.sourceCallId !== undefined;
      if (hasRun !== hasCall) return false;
      if (!hasRun) return true;
      return (
        typeof effect.sourceRunId === "string" &&
        effect.sourceRunId.length > 0 &&
        typeof effect.sourceCallId === "string" &&
        effect.sourceCallId.length > 0
      );
    }
    case "policy-blocked":
      return effect.policyCode === "EXPLORATION_TOOL_NOT_READ_ONLY";
    case "context-control":
      return true;
    case "unknown":
      return typeof effect.reason === "string" && effect.reason.length > 0;
    default:
      return false;
  }
}

/** Default effect for a public commit that did not name a trusted execution path. */
export function unspecifiedCommitToolBindingEffect(): ToolBindingEffect {
  return {
    kind: "unknown",
    reason: UNSPECIFIED_COMMIT_TOOL_BINDING_EFFECT_REASON,
  };
}

/** Effect assigned to v5 Tool Result bindings that carried no binding evidence. */
export function legacyV5ToolBindingEffect(): ToolBindingEffect {
  return {
    kind: "unknown",
    reason: LEGACY_V5_TOOL_BINDING_EFFECT_REASON,
  };
}
