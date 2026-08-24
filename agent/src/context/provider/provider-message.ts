import type { ContextBlockId, ToolCallId } from "../model/ids.js";
import type { ModelCall, ProviderContinuation } from "../model/execution.js";

/** Provider-neutral wire representation retaining exact block provenance. */
export type ProviderMessage =
  | {
      readonly role: "system";
      readonly content: string;
      readonly sourceBlockIds: readonly ContextBlockId[];
    }
  | {
      readonly role: "developer";
      readonly content: string;
      readonly sourceBlockIds: readonly ContextBlockId[];
    }
  | {
      readonly role: "user";
      readonly content: string;
      readonly sourceBlockIds: readonly ContextBlockId[];
    }
  | {
      readonly role: "assistant";
      readonly content: string;
      readonly sourceBlockIds: readonly ContextBlockId[];
    }
  | {
      readonly role: "assistant";
      readonly toolCall: {
        readonly id: ToolCallId;
        readonly name: string;
        readonly arguments: unknown;
      };
      readonly sourceBlockIds: readonly ContextBlockId[];
    }
  | {
      readonly role: "tool";
      readonly callId: ToolCallId;
      readonly content: unknown;
      readonly resultKind: "success" | "error" | "cancelled";
      readonly sourceBlockIds: readonly ContextBlockId[];
    };

/** Provider output description converted to an immutable ToolCallBlock. */
export interface ModelToolCallOutput {
  readonly id?: ToolCallId;
  readonly name: string;
  readonly arguments: unknown;
  readonly toolRevision: string;
  readonly environmentIdentity?: string;
}

/** Complete output committed atomically after provider streaming finishes. */
export interface ModelOutput {
  readonly content?: string;
  readonly toolCalls?: readonly ModelToolCallOutput[];
  readonly continuation?: ProviderContinuation | null;
}

/** Prepared call returned without initiating network I/O. */
export interface PreparedModelCall {
  readonly modelCall: ModelCall;
  readonly input: readonly ProviderMessage[];
  readonly deliveredReminderIds: readonly string[];
  readonly providerContinuation: ProviderContinuation | null;
}
