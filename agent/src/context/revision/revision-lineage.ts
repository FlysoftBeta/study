import { RevisionLineageError } from "../errors.js";
import type { ContextBlock, ToolCallBlock } from "../model/block.js";
import type {
  ContextOperation,
  ContextRevision,
} from "../model/context-revision.js";
import type { ContextRevisionId, ToolCallId } from "../model/ids.js";
import type { ContextStoreView } from "../store/context-store.js";

/**
 * Returns the complete descendant-to-root ancestry exactly as proven by
 * parentRevisionId. Missing parents and cycles are corruption, never a signal
 * to guess from equal Block snapshots.
 */
export function revisionAncestry(
  view: ContextStoreView,
  descendantRevisionId: ContextRevisionId,
): readonly ContextRevision[] {
  const descendant = view.getRevision(descendantRevisionId);
  if (descendant === undefined) {
    throw new RevisionLineageError("missing-revision", {
      revisionId: descendantRevisionId,
    });
  }
  const result: ContextRevision[] = [];
  const visited = new Set<ContextRevisionId>();
  let cursor: ContextRevision = descendant;
  for (;;) {
    if (visited.has(cursor.id)) {
      throw new RevisionLineageError("cycle", {
        descendantRevisionId,
        revisionId: cursor.id,
      });
    }
    visited.add(cursor.id);
    result.push(cursor);
    if (cursor.parentRevisionId === null) return result;
    const parent = view.getRevision(cursor.parentRevisionId);
    if (parent === undefined) {
      throw new RevisionLineageError("missing-revision", {
        descendantRevisionId,
        revisionId: cursor.parentRevisionId,
        childRevisionId: cursor.id,
      });
    }
    cursor = parent;
  }
}

/** Returns whether parent links prove that ancestor is at or above descendant. */
export function isRevisionAncestor(
  view: ContextStoreView,
  ancestorRevisionId: ContextRevisionId,
  descendantRevisionId: ContextRevisionId,
): boolean {
  if (view.getRevision(ancestorRevisionId) === undefined) {
    throw new RevisionLineageError("missing-revision", {
      revisionId: ancestorRevisionId,
    });
  }
  return revisionAncestry(view, descendantRevisionId).some(
    (revision) => revision.id === ancestorRevisionId,
  );
}

/**
 * Returns the inclusive ancestor-to-descendant path. The caller receives a
 * structured lineage error when either endpoint is missing, ancestry cycles,
 * or the requested ancestor cannot be reached.
 */
export function revisionPath(
  view: ContextStoreView,
  ancestorRevisionId: ContextRevisionId,
  descendantRevisionId: ContextRevisionId,
): readonly ContextRevision[] {
  if (view.getRevision(ancestorRevisionId) === undefined) {
    throw new RevisionLineageError("missing-revision", {
      revisionId: ancestorRevisionId,
    });
  }
  const ancestry = revisionAncestry(view, descendantRevisionId);
  const ancestorIndex = ancestry.findIndex(
    (revision) => revision.id === ancestorRevisionId,
  );
  if (ancestorIndex < 0) {
    throw new RevisionLineageError("not-ancestor", {
      ancestorRevisionId,
      descendantRevisionId,
    });
  }
  return ancestry.slice(0, ancestorIndex + 1).reverse();
}

/** Block IDs named by one Revision operation, including later-removed IDs. */
export function revisionOperationTouchedBlockIds(
  revision: ContextRevision,
): readonly string[] {
  const operation = revision.operation;
  switch (operation.kind) {
    case "initial":
      return revision.blockIds;
    case "append":
    case "insert":
      return operation.insertedBlockIds;
    case "replace":
      return [...operation.removedBlockIds, ...operation.insertedBlockIds];
    case "compaction":
      return [...operation.removedBlockIds, operation.summaryBlockId];
    case "expire-injection":
      return operation.removedBlockIds;
    case "bind-tool-observation":
      return [operation.toolResultBlockId];
    case "prefix-squash":
      return operation.summaryBlockId === null
        ? []
        : [operation.summaryBlockId];
    default:
      throw new RevisionLineageError("unknown-operation", {
        revisionId: revision.id,
        operationKind: (operation as ContextOperation).kind,
      });
  }
}

/** One Block first named by a descendant Revision after a proven ancestor. */
export interface IntroducedContextBlock {
  readonly revisionId: ContextRevisionId;
  readonly block: ContextBlock;
}

/**
 * Walks the single-parent path and returns Blocks first introduced after
 * `ancestorRevisionId`. Current visible Context is not sufficient: Compaction
 * can replace Tool Results with summaries while earlier Revisions still name
 * the immutable Block IDs.
 */
export function collectIntroducedBlocksBetween(
  view: ContextStoreView,
  ancestorRevisionId: ContextRevisionId,
  descendantRevisionId: ContextRevisionId,
): readonly IntroducedContextBlock[] {
  const path = revisionPath(view, ancestorRevisionId, descendantRevisionId);
  const introduced: IntroducedContextBlock[] = [];
  const seen = new Set<string>();
  for (let index = 1; index < path.length; index += 1) {
    const revision = path[index];
    const parent = path[index - 1];
    if (revision === undefined || parent === undefined) {
      throw new RevisionLineageError("missing-revision", {
        ancestorRevisionId,
        descendantRevisionId,
      });
    }
    revisionOperationTouchedBlockIds(revision);
    const parentIds = new Set(parent.blockIds);
    for (const blockId of revision.blockIds) {
      if (parentIds.has(blockId) || seen.has(blockId)) continue;
      const block = view.getBlock(blockId);
      if (block === undefined) {
        throw new RevisionLineageError("missing-block", {
          revisionId: revision.id,
          blockId,
        });
      }
      seen.add(blockId);
      introduced.push({ revisionId: revision.id, block });
    }
  }
  return introduced;
}

/**
 * Finds the Tool Call Block for `callId` on the ancestor chain of `revisionId`.
 * Compacted later Revisions may omit the Call from the live snapshot.
 */
export function findToolCallOnRevisionLineage(
  view: ContextStoreView,
  revisionId: ContextRevisionId,
  callId: ToolCallId,
): ToolCallBlock | undefined {
  for (const revision of revisionAncestry(view, revisionId)) {
    for (const blockId of revision.blockIds) {
      const block = view.getBlock(blockId);
      if (block?.kind === "tool-call" && block.callId === callId) {
        return block;
      }
    }
  }
  return undefined;
}
