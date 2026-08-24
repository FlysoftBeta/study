import { AnchorResolutionError, InvalidContextRangeError } from "../errors.js";
import type { ContextBlock } from "../model/block.js";
import type { ContextAnchor, ContextRange } from "../model/context-revision.js";
import type { ContextBlockId } from "../model/ids.js";

/** Resolves stable anchors and inclusive ranges against one immutable block sequence. */
export class AnchorResolver {
  /** Returns the insertion offset for a uniquely resolved anchor or throws. */
  public resolveAnchor(
    blockIds: readonly ContextBlockId[],
    blocks: readonly ContextBlock[],
    anchor: ContextAnchor,
  ): number {
    switch (anchor.kind) {
      case "head":
        return 0;
      case "tail":
        return blockIds.length;
      case "before":
        return this.uniqueIndex(blockIds, anchor.blockId, anchor);
      case "after":
        return this.uniqueIndex(blockIds, anchor.blockId, anchor) + 1;
      case "slot":
        return this.resolveSlot(blockIds, blocks, anchor.name);
    }
  }

  /** Returns validated inclusive offsets and exact covered Block IDs. */
  public resolveRange(
    blockIds: readonly ContextBlockId[],
    range: ContextRange,
  ): {
    readonly from: number;
    readonly through: number;
    readonly blockIds: readonly ContextBlockId[];
  } {
    const from = this.rangeEndpoint(blockIds, range.fromBlockId, "from");
    const through = this.rangeEndpoint(
      blockIds,
      range.throughBlockId,
      "through",
    );
    if (from > through) {
      throw new InvalidContextRangeError(
        "Context range endpoints are reversed.",
        { range },
      );
    }
    return { from, through, blockIds: blockIds.slice(from, through + 1) };
  }

  private uniqueIndex(
    blockIds: readonly ContextBlockId[],
    id: ContextBlockId,
    anchor: ContextAnchor,
  ): number {
    const matches = blockIds.flatMap((candidate, index) =>
      candidate === id ? [index] : [],
    );
    if (matches.length !== 1) {
      throw new AnchorResolutionError(
        "Block anchor must resolve exactly once.",
        {
          anchor,
          matches: matches.length,
        },
      );
    }
    return matches[0] as number;
  }

  private rangeEndpoint(
    blockIds: readonly ContextBlockId[],
    id: ContextBlockId,
    endpoint: "from" | "through",
  ): number {
    const matches = blockIds.flatMap((candidate, index) =>
      candidate === id ? [index] : [],
    );
    if (matches.length !== 1) {
      throw new InvalidContextRangeError(
        "Context range endpoint must resolve exactly once.",
        {
          endpoint,
          blockId: id,
          matches: matches.length,
        },
      );
    }
    return matches[0] as number;
  }

  private resolveSlot(
    blockIds: readonly ContextBlockId[],
    blocks: readonly ContextBlock[],
    name: Extract<ContextAnchor, { readonly kind: "slot" }>["name"],
  ): number {
    switch (name) {
      case "after-system-instructions": {
        let index = 0;
        while (
          index < blocks.length &&
          (blocks[index]?.kind === "system-instruction" ||
            blocks[index]?.kind === "developer-instruction")
        ) {
          index += 1;
        }
        return index;
      }
      case "before-current-user-input": {
        for (let index = blocks.length - 1; index >= 0; index -= 1) {
          if (blocks[index]?.kind === "user-message") {
            return index;
          }
        }
        throw new AnchorResolutionError(
          "No user input exists for the requested slot.",
          {
            slot: name,
            blockIds,
          },
        );
      }
      case "before-next-model-output":
        return blockIds.length;
    }
  }
}
