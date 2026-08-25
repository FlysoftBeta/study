import { InvalidRunStateTransitionError } from "../errors.js";
import type { RunEvent, RunExecutionState } from "../model/execution.js";

/** Exhaustive, side-effect-free state transition for one Execution Branch. */
export function transition(
  current: RunExecutionState,
  event: RunEvent,
): RunExecutionState {
  if (event.kind === "steer-queued") return current;
  if (event.kind === "branch-failed") {
    if (current.kind !== "completed" && current.kind !== "failed") {
      return { kind: "failed", error: event.error };
    }
    throw invalid(current, event);
  }
  if (event.kind === "branch-paused")
    return { kind: "paused", reason: event.reason };
  if (event.kind === "branch-completed") {
    if (
      current.kind === "model-streaming" ||
      current.kind === "tool-running" ||
      current.kind === "failed"
    ) {
      throw invalid(current, event);
    }
    return { kind: "completed" };
  }
  if (event.kind === "prepare-model-call") {
    if (isModelReady(current)) return current;
    throw invalid(current, event);
  }
  if (event.kind === "model-started") {
    if (isModelReady(current))
      return { kind: "model-streaming", modelCallId: event.modelCallId };
    throw invalid(current, event);
  }
  if (event.kind === "model-output-committed") {
    if (
      current.kind !== "model-streaming" ||
      current.modelCallId !== event.modelCallId
    ) {
      throw invalid(current, event);
    }
    return event.toolCallIds.length > 0
      ? { kind: "tool-pending", callIds: [...event.toolCallIds] }
      : { kind: "model-output-committed", modelCallId: event.modelCallId };
  }
  if (event.kind === "tool-started") {
    if (
      current.kind === "tool-pending" &&
      current.callIds.includes(event.callId)
    ) {
      return { kind: "tool-running", callId: event.callId };
    }
    throw invalid(current, event);
  }
  if (event.kind === "tool-result-committed") {
    if (
      (current.kind === "tool-running" && current.callId === event.callId) ||
      (current.kind === "tool-pending" &&
        current.callIds.includes(event.callId))
    ) {
      if (current.kind === "tool-pending" && current.callIds.length > 1) {
        return {
          kind: "tool-pending",
          callIds: current.callIds.filter((callId) => callId !== event.callId),
        };
      }
      return { kind: "tool-result-committed", callId: event.callId };
    }
    throw invalid(current, event);
  }
  if (event.kind === "steer-applied") {
    if (
      current.kind === "model-output-committed" ||
      current.kind === "tool-result-committed"
    ) {
      // The persisted state must remember that the intervention needs another model call.
      return { kind: "ready-for-model" };
    }
    if (current.kind === "ready-for-model" || current.kind === "tool-pending") {
      return current;
    }
    throw invalid(current, event);
  }
  return event satisfies never;
}

function isModelReady(state: RunExecutionState): boolean {
  return (
    state.kind === "ready-for-model" ||
    state.kind === "model-output-committed" ||
    state.kind === "tool-result-committed"
  );
}

function invalid(
  current: RunExecutionState,
  event: RunEvent,
): InvalidRunStateTransitionError {
  return new InvalidRunStateTransitionError(current.kind, event.kind);
}
