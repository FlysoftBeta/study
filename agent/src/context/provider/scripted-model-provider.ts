import { ContextInvariantError } from "../errors.js";
import type { ModelProvider } from "./model-provider.js";
import type { ModelOutput, ProviderMessage } from "./provider-message.js";
import type { ProviderContinuation } from "../model/execution.js";

/** Deterministic fake provider that records exact inputs and consumes queued outputs. */
export class ScriptedModelProvider implements ModelProvider {
  public readonly name: string;
  public readonly calls: Array<{
    readonly messages: readonly ProviderMessage[];
    readonly continuation: ProviderContinuation | null;
  }> = [];
  private readonly outputs: ModelOutput[];

  public constructor(outputs: readonly ModelOutput[] = [], name = "scripted") {
    this.outputs = [...outputs];
    this.name = name;
  }

  /** Adds one deterministic output to the fake provider queue. */
  public enqueue(output: ModelOutput): void {
    this.outputs.push(output);
  }

  /** Records exact input and consumes the next queued output without network access. */
  public async complete(input: {
    readonly messages: readonly ProviderMessage[];
    readonly continuation: ProviderContinuation | null;
    readonly signal?: AbortSignal;
  }): Promise<ModelOutput> {
    if (input.signal?.aborted === true) {
      throw input.signal.reason;
    }
    this.calls.push(
      structuredClone({
        messages: input.messages,
        continuation: input.continuation,
      }),
    );
    const output = this.outputs.shift();
    if (output === undefined) {
      throw new ContextInvariantError(
        "Scripted provider has no queued output.",
      );
    }
    return structuredClone(output);
  }
}
