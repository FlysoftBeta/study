import type { ContextMaintenanceAttemptId } from "../../context/model/ids.js";
import type { CompactionSource } from "../../context/provider/compaction-source.js";

/** Explicit external port used between Maintenance begin and optimistic commit. */
export interface CompactionSummaryGenerator {
  readonly identity: string;
  generate(input: {
    readonly attemptId: ContextMaintenanceAttemptId;
    readonly source: CompactionSource;
    readonly targetUnits: number;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly content: string }>;
}
