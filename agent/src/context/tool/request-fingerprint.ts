import { createHash } from "node:crypto";
import { ContextInvariantError } from "../errors.js";

/** Deterministic JSON encoding with lexicographically ordered object keys. */
export function canonicalJson(value: unknown): string {
  const ancestors = new Set<object>();
  const encode = (candidate: unknown): string => {
    if (candidate === null) return "null";
    switch (typeof candidate) {
      case "string":
        return JSON.stringify(candidate);
      case "boolean":
        return candidate ? "true" : "false";
      case "number":
        if (!Number.isFinite(candidate)) {
          throw new ContextInvariantError(
            "Canonical JSON rejects non-finite numbers.",
          );
        }
        return Object.is(candidate, -0) ? "0" : String(candidate);
      case "object": {
        if (ancestors.has(candidate)) {
          throw new ContextInvariantError(
            "Canonical JSON rejects cyclic values.",
          );
        }
        ancestors.add(candidate);
        let result: string;
        if (Array.isArray(candidate)) {
          result = `[${candidate.map((item) => encode(item)).join(",")}]`;
        } else {
          const object = candidate as Record<string, unknown>;
          const entries = Object.keys(object)
            .sort()
            .flatMap((key) =>
              object[key] === undefined
                ? []
                : [`${JSON.stringify(key)}:${encode(object[key])}`],
            );
          result = `{${entries.join(",")}}`;
        }
        ancestors.delete(candidate);
        return result;
      }
      case "undefined":
      case "bigint":
      case "function":
      case "symbol":
        throw new ContextInvariantError(
          `Canonical JSON rejects values of type ${typeof candidate}.`,
        );
    }
    throw new ContextInvariantError(
      "Canonical JSON encountered an unreachable value type.",
    );
  };
  return encode(value);
}

/** Computes a stable request identity independent of object-key insertion order. */
export function requestFingerprint(input: {
  readonly toolName: string;
  readonly arguments: unknown;
  readonly toolRevision: string;
  readonly environmentIdentity?: string;
}): string {
  const canonical = canonicalJson({
    arguments: input.arguments,
    environmentIdentity: input.environmentIdentity,
    toolName: input.toolName,
    toolRevision: input.toolRevision,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/** Fingerprint of a persisted Tool Call Block, using the same canonical request identity. */
export function toolCallRequestFingerprint(call: {
  readonly toolName: string;
  readonly arguments: unknown;
  readonly toolRevision: string;
  readonly environmentIdentity?: string;
}): string {
  return requestFingerprint({
    toolName: call.toolName,
    arguments: call.arguments,
    toolRevision: call.toolRevision,
    ...(call.environmentIdentity === undefined
      ? {}
      : { environmentIdentity: call.environmentIdentity }),
  });
}
