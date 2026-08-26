import { InvalidContextControlArgumentsError } from "../errors.js";
import {
  MAX_CONTEXT_REQUEST_ID_BYTES,
  MAX_EXPLORATION_GOAL_BYTES,
} from "./exploration-service.js";
import { MAX_EXPLORATION_SUMMARY_BYTES } from "../model/prefix-squash.js";

export const OPEN_EXPLORATION_TOOL_NAME = "context.exploration.open";
export const CLOSE_EXPLORATION_TOOL_NAME = "context.exploration.close";
export const EXPLORATION_CONTROL_REVISION = "1";

/** Exact arguments accepted by the built-in exploration opening Tool. */
export interface OpenExplorationArguments {
  readonly goal: string;
}

/** Exact arguments accepted by the built-in exploration closing Tool. */
export type CloseExplorationArguments =
  | { readonly disposition: "keep" }
  | {
      readonly disposition: "squash";
      readonly retainedSummary: string;
      readonly externalEffectsAssertion: "none-or-read-only";
    };

/** Validates exact keys and normalizes the model-authored goal. */
export function validateOpenExplorationArguments(
  value: unknown,
): OpenExplorationArguments {
  const object = plainObject(value);
  assertExactKeys(object, ["goal"]);
  const goal = boundedString(object.goal, "goal", MAX_EXPLORATION_GOAL_BYTES);
  return { goal };
}

/** Validates the discriminated close schema without accepting extra fields. */
export function validateCloseExplorationArguments(
  value: unknown,
): CloseExplorationArguments {
  const object = plainObject(value);
  if (object.disposition === "keep") {
    assertExactKeys(object, ["disposition"]);
    return { disposition: "keep" };
  }
  if (object.disposition !== "squash") {
    throw invalid("disposition must be 'keep' or 'squash'.");
  }
  assertExactKeys(object, [
    "disposition",
    "externalEffectsAssertion",
    "retainedSummary",
  ]);
  if (object.externalEffectsAssertion !== "none-or-read-only") {
    throw invalid(
      "externalEffectsAssertion must be 'none-or-read-only' for squash.",
    );
  }
  return {
    disposition: "squash",
    retainedSummary: boundedString(
      object.retainedSummary,
      "retainedSummary",
      MAX_EXPLORATION_SUMMARY_BYTES,
    ),
    externalEffectsAssertion: "none-or-read-only",
  };
}

/** Validates Runtime-generated control request IDs through the shared limit. */
export function validateControlRequestId(value: string): string {
  return boundedString(value, "requestId", MAX_CONTEXT_REQUEST_ID_BYTES);
}

function plainObject(value: unknown): Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw invalid("arguments must be a plain JSON object.");
  }
  return value as Record<string, unknown>;
}

function assertExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): void {
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  if (
    actual.length !== sortedExpected.length ||
    actual.some((key, index) => key !== sortedExpected[index])
  ) {
    throw invalid(
      `arguments must contain exactly: ${sortedExpected.join(", ")}.`,
    );
  }
}

function boundedString(
  value: unknown,
  field: string,
  maxBytes: number,
): string {
  if (typeof value !== "string") {
    throw invalid(`${field} must be a string.`);
  }
  const normalized = value.trim();
  const bytes = new TextEncoder().encode(normalized).byteLength;
  if (normalized.length === 0 || bytes > maxBytes) {
    throw invalid(
      `${field} must be non-empty and at most ${maxBytes} UTF-8 bytes.`,
    );
  }
  return normalized;
}

function invalid(message: string): InvalidContextControlArgumentsError {
  return new InvalidContextControlArgumentsError(message);
}
