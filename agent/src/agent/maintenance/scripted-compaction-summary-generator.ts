import { ContextInvariantError } from "../../context/errors.js";
import type { CompactionSummaryGenerator } from "./compaction-summary-generator.js";

/** Deterministic maintenance fake with exact calls and queued summaries/errors. */
export class ScriptedCompactionSummaryGenerator implements CompactionSummaryGenerator {
  public readonly identity: string;
  public readonly calls: Array<
    Parameters<CompactionSummaryGenerator["generate"]>[0]
  > = [];
  private readonly outputs: Array<string | Error>;

  public constructor(
    outputs: readonly (string | Error)[] = [],
    identity = "scripted-compaction-v1",
  ) {
    this.outputs = [...outputs];
    this.identity = identity;
  }

  public enqueue(output: string | Error): void {
    this.outputs.push(output);
  }

  public async generate(
    input: Parameters<CompactionSummaryGenerator["generate"]>[0],
  ): Promise<{ readonly content: string }> {
    if (input.signal?.aborted === true) throw abortError(input.signal);
    this.calls.push(structuredClone(input));
    const output = this.outputs.shift();
    if (output === undefined) {
      throw new ContextInvariantError(
        "Scripted Compaction generator has no queued output.",
      );
    }
    if (output instanceof Error) throw output;
    return { content: output };
  }
}

function abortError(signal: AbortSignal): Error {
  const error = new Error(
    typeof signal.reason === "string" ? signal.reason : "Aborted",
  );
  error.name = "AbortError";
  return error;
}
