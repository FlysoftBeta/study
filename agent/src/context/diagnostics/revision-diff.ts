import { EntityNotFoundError } from "../errors.js";
import type { ContextRevisionId } from "../model/ids.js";
import {
  isRevisionAncestor,
  revisionPath,
} from "../revision/revision-lineage.js";
import type { ContextStore } from "../store/context-store.js";
import type { ContextSequenceDiff } from "./diagnostic-types.js";

/** Explains two complete Block sequences as one common-prefix/suffix splice. */
export class RevisionDiffService {
  public constructor(private readonly store: ContextStore) {}

  public async diff(input: {
    readonly fromRevisionId: ContextRevisionId;
    readonly toRevisionId: ContextRevisionId;
  }): Promise<ContextSequenceDiff> {
    return this.store.read(async (view) => {
      const from = requireRevision(
        view.getRevision(input.fromRevisionId),
        input.fromRevisionId,
      );
      const to = requireRevision(
        view.getRevision(input.toRevisionId),
        input.toRevisionId,
      );
      let prefixLength = 0;
      while (
        prefixLength < from.blockIds.length &&
        prefixLength < to.blockIds.length &&
        from.blockIds[prefixLength] === to.blockIds[prefixLength]
      ) {
        prefixLength += 1;
      }
      let suffixLength = 0;
      while (
        suffixLength < from.blockIds.length - prefixLength &&
        suffixLength < to.blockIds.length - prefixLength &&
        from.blockIds[from.blockIds.length - 1 - suffixLength] ===
          to.blockIds[to.blockIds.length - 1 - suffixLength]
      ) {
        suffixLength += 1;
      }

      const same = from.id === to.id;
      const forward = !same && isRevisionAncestor(view, from.id, to.id);
      const reverse =
        !same && !forward && isRevisionAncestor(view, to.id, from.id);
      const operationLineage = forward
        ? revisionPath(view, from.id, to.id)
            .slice(1)
            .map((revision) => ({
              direction: "forward" as const,
              revisionId: revision.id,
              operationKind: revision.operation.kind,
            }))
        : reverse
          ? revisionPath(view, to.id, from.id)
              .slice(1)
              .reverse()
              .map((revision) => ({
                direction: "reverse" as const,
                revisionId: revision.id,
                operationKind: revision.operation.kind,
              }))
          : [];
      return {
        fromRevisionId: from.id,
        toRevisionId: to.id,
        relationship: same
          ? "same"
          : forward
            ? "from-ancestor-of-to"
            : reverse
              ? "to-ancestor-of-from"
              : "unrelated",
        commonPrefixBlockIds: from.blockIds.slice(0, prefixLength),
        removedMiddleBlockIds: from.blockIds.slice(
          prefixLength,
          from.blockIds.length - suffixLength,
        ),
        insertedMiddleBlockIds: to.blockIds.slice(
          prefixLength,
          to.blockIds.length - suffixLength,
        ),
        commonSuffixBlockIds:
          suffixLength === 0 ? [] : from.blockIds.slice(-suffixLength),
        operationLineage,
      };
    });
  }
}

function requireRevision<T>(value: T | undefined, id: string): T {
  if (value === undefined) throw new EntityNotFoundError("revision", id);
  return value;
}
