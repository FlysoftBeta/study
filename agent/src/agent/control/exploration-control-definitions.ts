import {
  CLOSE_EXPLORATION_TOOL_NAME,
  EXPLORATION_CONTROL_REVISION,
  OPEN_EXPLORATION_TOOL_NAME,
} from "../../context/exploration/exploration-control-validator.js";
import type { ProviderToolDefinition } from "../../context/provider/provider-message.js";

/** Provider declarations for Runtime-owned Context control Tools. */
export const EXPLORATION_CONTROL_TOOL_DEFINITIONS: readonly ProviderToolDefinition[] =
  Object.freeze([
    {
      name: OPEN_EXPLORATION_TOOL_NAME,
      description:
        "Open a temporary read-only exploration whose complete trace can later be kept or squashed.",
      toolRevision: EXPLORATION_CONTROL_REVISION,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["goal"],
        properties: {
          goal: { type: "string", minLength: 1 },
        },
      },
    },
    {
      name: CLOSE_EXPLORATION_TOOL_NAME,
      description:
        "Close the active exploration by keeping its trace or squashing it to a short retained summary.",
      toolRevision: EXPLORATION_CONTROL_REVISION,
      inputSchema: {
        oneOf: [
          {
            type: "object",
            additionalProperties: false,
            required: ["disposition"],
            properties: { disposition: { const: "keep" } },
          },
          {
            type: "object",
            additionalProperties: false,
            required: [
              "disposition",
              "retainedSummary",
              "externalEffectsAssertion",
            ],
            properties: {
              disposition: { const: "squash" },
              retainedSummary: { type: "string", minLength: 1 },
              externalEffectsAssertion: { const: "none-or-read-only" },
            },
          },
        ],
      },
    },
  ]);

/** True only for names owned by the built-in exploration protocol. */
export function isExplorationControlTool(name: string): boolean {
  return (
    name === OPEN_EXPLORATION_TOOL_NAME || name === CLOSE_EXPLORATION_TOOL_NAME
  );
}
