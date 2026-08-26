import type { ContextBlock } from "../model/block.js";

/** Logical authority shared by provider rendering and safe diagnostics. */
export type ContextBlockAuthority =
  "system" | "developer" | "user" | "assistant" | "tool";

/** Exhaustive authority table; summaries and interventions never gain authority. */
export const CONTEXT_BLOCK_AUTHORITY = {
  "system-instruction": "system",
  "developer-instruction": "developer",
  "user-message": "user",
  "assistant-message": "assistant",
  "tool-call": "assistant",
  "tool-result": "tool",
  "historical-summary": "user",
  "exploration-summary": "user",
  reminder: "developer",
  steer: "user",
  "current-state": "user",
} as const satisfies Readonly<
  Record<ContextBlock["kind"], ContextBlockAuthority>
>;

/** Returns dynamic Reminder authority and static authority for every other Block. */
export function contextBlockAuthority(
  block: ContextBlock,
): ContextBlockAuthority {
  return block.kind === "reminder"
    ? block.authority
    : CONTEXT_BLOCK_AUTHORITY[block.kind];
}
