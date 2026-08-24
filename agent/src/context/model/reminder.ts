import type {
  ContextBlockId,
  ContextRevisionId,
  ExecutionBranchId,
  ModelCallId,
  ReminderDeliveryId,
  ReminderId,
  RunId,
} from "./ids.js";
import type { ContextAnchor } from "./context-revision.js";

/** Scheduled high-authority injection with an explicit trigger and lifetime. */
export interface Reminder {
  readonly id: ReminderId;
  readonly runId: RunId;
  readonly content: string;
  readonly authority: "system" | "developer";
  readonly trigger:
    | { readonly kind: "before-next-model-call" }
    | { readonly kind: "after-tool-result"; readonly toolName?: string }
    | { readonly kind: "after-compaction" }
    | { readonly kind: "every-model-calls"; readonly interval: number };
  readonly placement: ContextAnchor;
  readonly lifetime:
    | { readonly kind: "one-model-call" }
    | { readonly kind: "until-acknowledged" }
    | { readonly kind: "run-branch" }
    | { readonly kind: "sticky" };
  readonly status: "scheduled" | "active" | "expired" | "cancelled";
  readonly deliveryCount: number;
  readonly createdAt: number;
}

/** Input accepted by ContextEngine.scheduleReminder. */
export type ScheduleReminderInput = Omit<
  Reminder,
  "id" | "status" | "deliveryCount" | "createdAt"
>;

/** Audit record linking injection, consumption, and expiry revisions. */
export interface ReminderDelivery {
  readonly id: ReminderDeliveryId;
  readonly reminderId: ReminderId;
  readonly branchId: ExecutionBranchId;
  readonly blockId: ContextBlockId;
  readonly insertedRevisionId: ContextRevisionId;
  readonly modelCallId: ModelCallId | null;
  readonly ordinal: number;
  readonly expiredRevisionId: ContextRevisionId | null;
  readonly createdAt: number;
}
