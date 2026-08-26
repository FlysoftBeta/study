import { EntityNotFoundError } from "../errors.js";
import type { ContextBlock } from "../model/block.js";
import type { ContextRevisionId } from "../model/ids.js";
import { contextBlockAuthority } from "../provider/block-authority.js";
import { revisionAncestry } from "../revision/revision-lineage.js";
import type { ContextStore } from "../store/context-store.js";
import { analyzeToolProtocolBoundaries } from "../capacity/tool-protocol-boundaries.js";
import type { ContextRevisionInspection } from "./diagnostic-types.js";

const MAX_PREVIEW_CODE_POINTS = 200;

/** Pure read service for one Revision; it never materializes interventions. */
export class ContextInspector {
  public constructor(private readonly store: ContextStore) {}

  public async inspect(input: {
    readonly revisionId: ContextRevisionId;
    readonly includeContent?: boolean;
  }): Promise<ContextRevisionInspection> {
    return this.store.read(async (view) => {
      const revision = requireEntity(
        view.getRevision(input.revisionId),
        "revision",
        input.revisionId,
      );
      const blocks = revision.blockIds.map((id) =>
        requireEntity(view.getBlock(id), "block", id),
      );
      const lineage = [...revisionAncestry(view, revision.id)]
        .reverse()
        .map((candidate) => ({
          revisionId: candidate.id,
          parentRevisionId: candidate.parentRevisionId,
          operationKind: candidate.operation.kind,
          createdAt: candidate.createdAt,
        }));
      const protocol = analyzeToolProtocolBoundaries(blocks);
      return {
        revision,
        lineage,
        blocks: blocks.map((block) => {
          const preview =
            input.includeContent === true
              ? boundedPreview(
                  previewSource(
                    block,
                    block.kind === "tool-result"
                      ? requireEntity(
                          view.getObservation(block.observationId),
                          "observation",
                          block.observationId,
                        ).content
                      : undefined,
                  ),
                )
              : { text: null, truncated: false };
          return {
            blockId: block.id,
            kind: block.kind,
            authority: contextBlockAuthority(block),
            origin: structuredClone(block.origin),
            contentPreview: preview.text,
            contentPreviewTruncated: preview.truncated,
          };
        }),
        protocol: {
          closed: protocol.pendingToolCallIds.length === 0,
          pendingToolCallIds: protocol.pendingToolCallIds,
        },
      };
    });
  }
}

function previewSource(block: ContextBlock, toolResult?: unknown): string {
  switch (block.kind) {
    case "system-instruction":
    case "developer-instruction":
    case "user-message":
    case "assistant-message":
    case "historical-summary":
    case "exploration-summary":
    case "reminder":
    case "steer":
    case "current-state":
      return block.content;
    case "tool-call":
      return `Tool call ${block.toolName}@${block.toolRevision} (${block.callId}); arguments: ${safeShape(
        block.arguments,
      )}`;
    case "tool-result":
      return `Tool result ${block.callId}; ${block.resultKind}; observation ${block.observationId}; result: ${safeShape(
        toolResult,
      )}`;
  }
}

function safeShape(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return `array(length=${value.length})`;
  if (typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `object(keys=${keys.slice(0, 20).join(",")}${
      keys.length > 20 ? ",…" : ""
    })`;
  }
  return typeof value;
}

function boundedPreview(value: string): {
  readonly text: string;
  readonly truncated: boolean;
} {
  const codePoints = Array.from(value);
  return {
    text: codePoints.slice(0, MAX_PREVIEW_CODE_POINTS).join(""),
    truncated: codePoints.length > MAX_PREVIEW_CODE_POINTS,
  };
}

function requireEntity<T>(value: T | undefined, entity: string, id: string): T {
  if (value === undefined) throw new EntityNotFoundError(entity, id);
  return value;
}
