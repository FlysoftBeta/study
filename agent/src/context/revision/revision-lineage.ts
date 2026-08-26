import { RevisionLineageError } from "../errors.js";
import type { ContextRevision } from "../model/context-revision.js";
import type { ContextRevisionId } from "../model/ids.js";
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
