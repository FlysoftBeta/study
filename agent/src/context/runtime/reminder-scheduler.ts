import type { Reminder } from "../model/reminder.js";

/** Runtime boundary against which scheduled Reminder triggers are evaluated. */
export type ReminderRuntimeEvent =
  | { readonly kind: "before-model-call" }
  | { readonly kind: "after-tool-result"; readonly toolName: string }
  | { readonly kind: "after-compaction" };

/** Pure trigger decision with stable authority/time/id ordering. */
export class ReminderScheduler {
  /** Returns due Reminders without mutating state or Context. */
  public due(
    reminders: readonly Reminder[],
    event: ReminderRuntimeEvent,
  ): readonly Reminder[] {
    return reminders
      .filter((reminder) => {
        if (reminder.status !== "scheduled") return false;
        switch (reminder.trigger.kind) {
          case "before-next-model-call":
            return event.kind === "before-model-call";
          case "after-tool-result":
            return (
              event.kind === "after-tool-result" &&
              (reminder.trigger.toolName === undefined ||
                reminder.trigger.toolName === event.toolName)
            );
          case "after-compaction":
            return event.kind === "after-compaction";
          case "every-model-calls":
            return false;
        }
      })
      .sort(
        (left, right) =>
          authorityOrder(left.authority) - authorityOrder(right.authority) ||
          left.createdAt - right.createdAt ||
          left.id.localeCompare(right.id),
      );
  }
}

function authorityOrder(authority: Reminder["authority"]): number {
  return authority === "system" ? 0 : 1;
}
