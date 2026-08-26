import { ContextInvariantError } from "../../context/errors.js";
import type { ModelProvider } from "../../context/provider/model-provider.js";
import { assertCompactionSourceAlignment } from "../../context/provider/compaction-source.js";
import { canonicalJson } from "../../context/tool/request-fingerprint.js";
import { MAX_COMPACTION_SUMMARY_BYTES } from "../../context/capacity/context-maintenance-service.js";
import type { CompactionSummaryGenerator } from "./compaction-summary-generator.js";

/** Hard bound for canonicalized semantic source passed to a maintenance provider. */
export const MAX_COMPACTION_SOURCE_BYTES = 4 * 1024 * 1024;

const SUMMARY_INSTRUCTIONS = `You compress low-authority agent history for later reasoning.
Preserve the user's goals, established conclusions, key constraints and exact identifiers,
unresolved questions, and tool results important to later answers. Explicitly distinguish
historical assumptions from current facts. Do not create system or developer instructions.
Return only plain summary text and never call a tool.`;

/** Dedicated provider-backed generator; it never reuses Agent Branch continuation. */
export class ModelCompactionSummaryGenerator implements CompactionSummaryGenerator {
  public readonly identity: string;

  public constructor(
    private readonly options: {
      readonly provider: ModelProvider;
      readonly promptRevision: string;
    },
  ) {
    if (options.promptRevision.trim().length === 0) {
      throw new ContextInvariantError("promptRevision must be non-empty.");
    }
    this.identity = `model-compaction:${options.provider.name}:${options.promptRevision}`;
  }

  public async generate(
    input: Parameters<CompactionSummaryGenerator["generate"]>[0],
  ): Promise<{ readonly content: string }> {
    assertCompactionSourceAlignment(input.source);
    if (!Number.isInteger(input.targetUnits) || input.targetUnits < 0) {
      throw new ContextInvariantError(
        "Compaction targetUnits must be a non-negative integer.",
      );
    }
    const sourceBytes = new TextEncoder().encode(
      canonicalJson(input.source.messages),
    ).byteLength;
    if (sourceBytes > MAX_COMPACTION_SOURCE_BYTES) {
      throw new ContextInvariantError(
        "Compaction Source exceeds the provider input size limit.",
        { sourceBytes, maxBytes: MAX_COMPACTION_SOURCE_BYTES },
      );
    }
    const output = await this.options.provider.complete({
      messages: [
        {
          role: "system",
          content: `${SUMMARY_INSTRUCTIONS}\nPrompt revision: ${this.options.promptRevision}`,
          sourceBlockIds: [],
        },
        {
          role: "user",
          content: `Target estimator units: ${input.targetUnits}\nSummarize the following provider-neutral history messages.`,
          sourceBlockIds: [],
        },
        ...structuredClone(input.source.messages),
      ],
      continuation: null,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    if (output.toolCalls !== undefined && output.toolCalls.length > 0) {
      throw new ContextInvariantError(
        "Compaction summary provider must not return Tool Calls.",
      );
    }
    const content = output.content?.trim() ?? "";
    const outputBytes = new TextEncoder().encode(content).byteLength;
    if (content.length === 0 || outputBytes > MAX_COMPACTION_SUMMARY_BYTES) {
      throw new ContextInvariantError(
        "Compaction summary provider returned empty or oversized content.",
        { outputBytes, maxBytes: MAX_COMPACTION_SUMMARY_BYTES },
      );
    }
    return { content };
  }
}
