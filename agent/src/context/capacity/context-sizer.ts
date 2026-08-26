import type { ContextBlock } from "../model/block.js";
import type { ContextBlockId, ContextRevisionId } from "../model/ids.js";
import type { ProviderMessage } from "../provider/provider-message.js";

/** Stable estimator result with exact per-Block attribution. */
export interface ContextMeasurement {
  readonly sizerId: string;
  readonly totalUnits: number;
  readonly blockUnits: readonly {
    readonly blockId: ContextBlockId;
    readonly units: number;
  }[];
}

/** Replaceable Context sizing port; units need not be exact provider tokens. */
export interface ContextSizer {
  readonly id: string;
  measure(input: {
    readonly revisionId: ContextRevisionId;
    readonly messages: readonly ProviderMessage[];
    readonly blocks: readonly ContextBlock[];
  }): Promise<ContextMeasurement>;
}
