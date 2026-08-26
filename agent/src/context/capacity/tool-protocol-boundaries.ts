import { ToolProtocolError } from "../errors.js";
import type { ContextBlock } from "../model/block.js";
import type { ToolCallId } from "../model/ids.js";

/** Closed cut positions use sequence indexes between Blocks, from 0 through length. */
export interface ToolProtocolBoundaries {
  readonly closedCutIndexes: ReadonlySet<number>;
  readonly pendingToolCallIds: readonly ToolCallId[];
}

/** Shared exact Tool Call/Result pairing analysis for validation and planning. */
export function analyzeToolProtocolBoundaries(
  blocks: readonly ContextBlock[],
): ToolProtocolBoundaries {
  const known = new Set<ToolCallId>();
  const pending = new Set<ToolCallId>();
  const completed = new Set<ToolCallId>();
  const closedCutIndexes = new Set<number>([0]);
  blocks.forEach((block, index) => {
    if (block.kind === "tool-call") {
      if (known.has(block.callId)) {
        throw new ToolProtocolError(
          "A Context contains duplicate Tool Call identifiers.",
          { callId: block.callId },
        );
      }
      known.add(block.callId);
      pending.add(block.callId);
    } else if (block.kind === "tool-result") {
      if (!known.has(block.callId) || completed.has(block.callId)) {
        throw new ToolProtocolError(
          "Tool Result must follow one unresolved known Tool Call.",
          { callId: block.callId, blockId: block.id },
        );
      }
      pending.delete(block.callId);
      completed.add(block.callId);
    }
    if (pending.size === 0) closedCutIndexes.add(index + 1);
  });
  return { closedCutIndexes, pendingToolCallIds: [...pending] };
}
