import {
  ToolRegistrationConflictError,
  UnsupportedToolRetryModeError,
} from "../errors.js";
import { ReservedToolNameError } from "../../context/errors.js";
import type { ProviderToolDefinition } from "../../context/provider/provider-message.js";
import type { ToolDefinition, ToolDescriptor } from "../model/tool.js";

/** Exact, deterministic Tool lookup keyed by both logical name and revision. */
export class ToolRegistry {
  private readonly definitions = new Map<string, ToolDefinition>();

  /** Registers one safe-to-retry Tool identity and rejects exact duplicates. */
  public register(tool: ToolDefinition): void {
    if (tool.name.startsWith("context.")) {
      throw new ReservedToolNameError(tool.name);
    }
    if (tool.retryMode !== "read-only" && tool.retryMode !== "idempotent") {
      throw new UnsupportedToolRetryModeError(
        tool.name,
        tool.revision,
        tool.retryMode,
      );
    }
    const key = registryKey(tool.name, tool.revision);
    if (this.definitions.has(key)) {
      throw new ToolRegistrationConflictError(tool.name, tool.revision);
    }
    this.definitions.set(key, tool);
  }

  /** Resolves only an exact name/revision pair; there is no "latest" fallback. */
  public resolve(name: string, revision: string): ToolDefinition | undefined {
    return this.definitions.get(registryKey(name, revision));
  }

  /** Returns stable metadata in deterministic name/revision order. */
  public list(): readonly ToolDescriptor[] {
    return [...this.definitions.values()]
      .map(({ name, revision, retryMode }) => ({
        name,
        revision,
        retryMode,
      }))
      .sort(
        (left, right) =>
          left.name.localeCompare(right.name) ||
          left.revision.localeCompare(right.revision),
      );
  }

  /** Produces Provider declarations without exposing executable handlers. */
  public providerDefinitions(): readonly ProviderToolDefinition[] {
    return [...this.definitions.values()]
      .sort(
        (left, right) =>
          left.name.localeCompare(right.name) ||
          left.revision.localeCompare(right.revision),
      )
      .map((tool) => ({
        name: tool.name,
        description:
          tool.description ?? `Tool ${tool.name} at revision ${tool.revision}.`,
        toolRevision: tool.revision,
        inputSchema: structuredClone(tool.inputSchema ?? { type: "object" }),
      }));
  }
}

function registryKey(name: string, revision: string): string {
  return `${name.length}:${name}${revision.length}:${revision}`;
}
