import type { ContextBlock } from "../model/block.js";
import type { ContextBlockAuthority } from "../provider/block-authority.js";
import type {
  ContextOperation,
  ContextRevision,
} from "../model/context-revision.js";
import type {
  ContextMaintenanceAttempt,
  ContextMaintenanceCompletion,
} from "../model/context-maintenance.js";
import type { ExecutionBranch, ModelCall, Run } from "../model/execution.js";
import type {
  ExplorationClosure,
  ExplorationScope,
} from "../model/exploration.js";
import type {
  ContextBlockId,
  ContextRevisionId,
  ToolCallId,
} from "../model/ids.js";
import type {
  PrefixCheckpoint,
  PrefixSquashRecord,
} from "../model/prefix-squash.js";
import type { Reminder, ReminderDelivery } from "../model/reminder.js";
import type { SafePoint, Steer } from "../model/steer.js";

/** Safe inspection of one immutable Revision and its exact root lineage. */
export interface ContextRevisionInspection {
  readonly revision: ContextRevision;
  readonly lineage: readonly {
    readonly revisionId: ContextRevisionId;
    readonly parentRevisionId: ContextRevisionId | null;
    readonly operationKind: ContextOperation["kind"];
    readonly createdAt: number;
  }[];
  readonly blocks: readonly {
    readonly blockId: ContextBlockId;
    readonly kind: ContextBlock["kind"];
    readonly authority: ContextBlockAuthority;
    readonly origin: unknown;
    readonly contentPreview: string | null;
    readonly contentPreviewTruncated: boolean;
  }[];
  readonly protocol: {
    readonly closed: boolean;
    readonly pendingToolCallIds: readonly ToolCallId[];
  };
}

/** One-splice explanation of two complete immutable Block sequences. */
export interface ContextSequenceDiff {
  readonly fromRevisionId: ContextRevisionId;
  readonly toRevisionId: ContextRevisionId;
  readonly relationship:
    "same" | "from-ancestor-of-to" | "to-ancestor-of-from" | "unrelated";
  readonly commonPrefixBlockIds: readonly ContextBlockId[];
  readonly removedMiddleBlockIds: readonly ContextBlockId[];
  readonly insertedMiddleBlockIds: readonly ContextBlockId[];
  readonly commonSuffixBlockIds: readonly ContextBlockId[];
  readonly operationLineage: readonly {
    readonly direction: "forward" | "reverse";
    readonly revisionId: ContextRevisionId;
    readonly operationKind: ContextOperation["kind"];
  }[];
}

/** Purely derived warning; diagnostics never repairs the underlying facts. */
export interface ExecutionBranchWarning {
  readonly code: string;
  readonly message: string;
}

/** Read-only audit aggregation explaining one Execution Branch. */
export interface ExecutionBranchExplanation {
  readonly run: Run;
  readonly turnId: string;
  readonly turnSelectedRunId: string | null;
  readonly branch: ExecutionBranch;
  readonly executionParentChain: readonly ExecutionBranch[];
  readonly contextLineage: ContextRevisionInspection["lineage"];
  readonly modelCalls: readonly ModelCall[];
  readonly safePoints: readonly SafePoint[];
  readonly steers: readonly Steer[];
  readonly reminders: readonly Reminder[];
  readonly reminderDeliveries: readonly ReminderDelivery[];
  readonly prefixCheckpoints: readonly PrefixCheckpoint[];
  readonly prefixSquashes: readonly PrefixSquashRecord[];
  readonly explorationScopes: readonly ExplorationScope[];
  readonly explorationClosures: readonly ExplorationClosure[];
  readonly maintenance: readonly {
    readonly attempt: ContextMaintenanceAttempt;
    readonly completion: ContextMaintenanceCompletion | null;
  }[];
  readonly selected: {
    readonly runSelectedBranchId: string | null;
    readonly branchSelected: boolean;
    readonly turnSelectedRun: boolean;
  };
  readonly warnings: readonly ExecutionBranchWarning[];
}
