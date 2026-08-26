import { ContextInvariantError } from "../errors.js";
import type { ContextBlockId } from "../model/ids.js";
import type { ProviderMessage } from "./provider-message.js";

/**
 * Exact structural evidence plus the Store-resolved semantic input for one
 * Compaction. Observation content lives only in messages, never in the Attempt.
 */
export interface CompactionSource {
  readonly sourceBlockIds: readonly ContextBlockId[];
  readonly messages: readonly ProviderMessage[];
}

/** Rejects missing, duplicate, reordered, or partially aggregated source coverage. */
export function assertCompactionSourceAlignment(
  source: CompactionSource,
): void {
  if (
    source.sourceBlockIds.length === 0 ||
    new Set(source.sourceBlockIds).size !== source.sourceBlockIds.length
  ) {
    throw new ContextInvariantError(
      "Compaction Source must contain a non-empty unique Block sequence.",
    );
  }
  if (source.messages.some((message) => message.sourceBlockIds.length === 0)) {
    throw new ContextInvariantError(
      "Every Compaction Source message must identify its complete source Blocks.",
    );
  }
  const projected = source.messages.flatMap(
    (message) => message.sourceBlockIds,
  );
  if (
    projected.length !== source.sourceBlockIds.length ||
    projected.some((blockId, index) => blockId !== source.sourceBlockIds[index])
  ) {
    throw new ContextInvariantError(
      "Compaction Source messages do not exactly cover sourceBlockIds in order.",
      { sourceBlockIds: source.sourceBlockIds, projectedBlockIds: projected },
    );
  }
}
