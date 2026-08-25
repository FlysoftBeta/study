import { ProviderOutputValidationError } from "../errors.js";
import type { ProviderContinuation } from "../model/execution.js";
import { canonicalJson } from "../tool/request-fingerprint.js";
import type { ModelOutput, ModelToolCallOutput } from "./provider-message.js";

/**
 * Validates and snapshots an untrusted Provider response before domain commit.
 * Returning a fresh value prevents later mutation of the Provider-owned object.
 */
export function validateModelOutput(output: unknown): ModelOutput {
  try {
    return validateModelOutputValue(output);
  } catch (error) {
    if (error instanceof ProviderOutputValidationError) throw error;
    throw new ProviderOutputValidationError(
      `Model output could not be inspected safely: ${errorMessage(error)}`,
      { path: "output" },
    );
  }
}

function validateModelOutputValue(output: unknown): ModelOutput {
  if (!isRecord(output)) {
    throw invalid("Model output must be a non-null object.", "output");
  }

  const hasContent = Object.hasOwn(output, "content");
  const content = output.content;
  if (hasContent && typeof content !== "string") {
    throw invalid("Model output content must be a string.", "content");
  }

  const hasToolCalls = Object.hasOwn(output, "toolCalls");
  const rawToolCalls = hasToolCalls ? output.toolCalls : undefined;
  if (hasToolCalls && !Array.isArray(rawToolCalls)) {
    throw invalid("Model output toolCalls must be an array.", "toolCalls");
  }
  const toolCalls = (Array.isArray(rawToolCalls) ? rawToolCalls : []).map(
    (call, index) => validateToolCall(call, index),
  );
  if (!hasContent && toolCalls.length === 0) {
    throw invalid(
      "Model output must contain content or at least one Tool Call.",
      "output",
    );
  }

  const explicitIds = new Set<string>();
  for (const [index, call] of toolCalls.entries()) {
    if (call.id === undefined) continue;
    if (explicitIds.has(call.id)) {
      throw invalid(
        `Model output contains duplicate Tool Call ID '${call.id}'.`,
        `toolCalls[${index}].id`,
      );
    }
    explicitIds.add(call.id);
  }

  const hasContinuation = Object.hasOwn(output, "continuation");
  let continuation: ProviderContinuation | null = null;
  if (hasContinuation) {
    const candidate = output.continuation;
    if (
      candidate !== null &&
      (!isRecord(candidate) || Array.isArray(candidate))
    ) {
      throw invalid(
        "Model output continuation must be null or an object.",
        "continuation",
      );
    }
    continuation = cloneCanonicalValue(
      candidate,
      "continuation",
    ) as ProviderContinuation | null;
  }

  return {
    ...(hasContent ? { content: content as string } : {}),
    ...(hasToolCalls ? { toolCalls } : {}),
    ...(hasContinuation ? { continuation } : {}),
  };
}

function validateToolCall(value: unknown, index: number): ModelToolCallOutput {
  const path = `toolCalls[${index}]`;
  if (!isRecord(value) || Array.isArray(value)) {
    throw invalid("Each Tool Call must be an object.", path);
  }
  if (typeof value.name !== "string" || value.name.trim().length === 0) {
    throw invalid("Tool Call name must be a non-empty string.", `${path}.name`);
  }
  if (
    typeof value.toolRevision !== "string" ||
    value.toolRevision.trim().length === 0
  ) {
    throw invalid(
      "Tool Call revision must be a non-empty string.",
      `${path}.toolRevision`,
    );
  }
  if (
    Object.hasOwn(value, "id") &&
    (typeof value.id !== "string" || value.id.trim().length === 0)
  ) {
    throw invalid("Tool Call ID must be a non-empty string.", `${path}.id`);
  }
  if (
    Object.hasOwn(value, "environmentIdentity") &&
    typeof value.environmentIdentity !== "string"
  ) {
    throw invalid(
      "Tool Call environmentIdentity must be a string.",
      `${path}.environmentIdentity`,
    );
  }
  if (!Object.hasOwn(value, "arguments")) {
    throw invalid("Tool Call arguments are required.", `${path}.arguments`);
  }

  const argumentsValue = cloneCanonicalValue(
    value.arguments,
    `${path}.arguments`,
  );
  return {
    ...(typeof value.id === "string" ? { id: value.id } : {}),
    name: value.name,
    arguments: argumentsValue,
    toolRevision: value.toolRevision,
    ...(typeof value.environmentIdentity === "string"
      ? { environmentIdentity: value.environmentIdentity }
      : {}),
  };
}

function cloneCanonicalValue(value: unknown, path: string): unknown {
  try {
    canonicalJson(value);
    return structuredClone(value);
  } catch (error) {
    throw invalid(
      `Model output ${path} is not safely canonicalizable: ${errorMessage(error)}`,
      path,
    );
  }
}

function invalid(message: string, path: string): ProviderOutputValidationError {
  return new ProviderOutputValidationError(message, { path });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorMessage(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return "unknown validation failure";
  }
}
