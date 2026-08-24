import type { ModelOutput, ProviderMessage } from "./provider-message.js";
import type { ProviderContinuation } from "../model/execution.js";

/** Replaceable model completion port; logical revisions remain provider-independent. */
export interface ModelProvider {
  readonly name: string;
  /** Produces one complete output from validated provider-neutral messages. */
  complete(input: {
    readonly messages: readonly ProviderMessage[];
    readonly continuation: ProviderContinuation | null;
    readonly signal?: AbortSignal;
  }): Promise<ModelOutput>;
}
