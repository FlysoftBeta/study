import type {
  ModelOutput,
  ProviderMessage,
  ProviderToolDefinition,
} from "./provider-message.js";
import type { ProviderContinuation } from "../model/execution.js";

/** Complete provider request assembled outside the logical Context document. */
export interface ModelProviderRequest {
  readonly messages: readonly ProviderMessage[];
  readonly tools?: readonly ProviderToolDefinition[];
  readonly continuation: ProviderContinuation | null;
  readonly signal?: AbortSignal;
}

/** Replaceable model completion port; logical revisions remain provider-independent. */
export interface ModelProvider {
  readonly name: string;
  /** Produces one complete output from validated provider-neutral messages. */
  complete(input: ModelProviderRequest): Promise<ModelOutput>;
}
