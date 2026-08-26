import type { ContextBlock } from "../model/block.js";
import type { ContextRevision } from "../model/context-revision.js";
import type {
  ContextMaintenanceAttempt,
  ContextMaintenanceCompletion,
} from "../model/context-maintenance.js";
import type { Conversation, Turn } from "../model/conversation.js";
import type {
  ExecutionBranch,
  ModelCall,
  Run,
  SelectionAuditEvent,
} from "../model/execution.js";
import type {
  ExplorationClosure,
  ExplorationScope,
} from "../model/exploration.js";
import type { ContextOperationRequest } from "../model/operation-request.js";
import type { Reminder, ReminderDelivery } from "../model/reminder.js";
import type {
  PrefixCheckpoint,
  PrefixSquashRecord,
} from "../model/prefix-squash.js";
import type { SafePoint, Steer } from "../model/steer.js";
import type { ToolObservation } from "../model/tool-observation.js";

/** Serialized adapter state. Domain services never depend on this physical layout. */
export interface ContextStoreSnapshot {
  readonly schemaVersion: 6;
  readonly conversations: readonly Conversation[];
  readonly turns: readonly Turn[];
  readonly blocks: readonly ContextBlock[];
  readonly revisions: readonly ContextRevision[];
  readonly runs: readonly Run[];
  readonly branches: readonly ExecutionBranch[];
  readonly modelCalls: readonly ModelCall[];
  readonly observations: readonly ToolObservation[];
  readonly reminders: readonly Reminder[];
  readonly reminderDeliveries: readonly ReminderDelivery[];
  readonly steers: readonly Steer[];
  readonly safePoints: readonly SafePoint[];
  readonly selectionEvents: readonly SelectionAuditEvent[];
  readonly prefixCheckpoints: readonly PrefixCheckpoint[];
  readonly prefixSquashes: readonly PrefixSquashRecord[];
  readonly explorationScopes: readonly ExplorationScope[];
  readonly explorationClosures: readonly ExplorationClosure[];
  readonly operationRequests: readonly ContextOperationRequest[];
  readonly contextMaintenanceAttempts: readonly ContextMaintenanceAttempt[];
  readonly contextMaintenanceCompletions: readonly ContextMaintenanceCompletion[];
}

/** Read-only, entity-oriented persistence view used by domain services. */
export interface ContextStoreView {
  /** Reads one Conversation by ID. */
  getConversation(id: string): Conversation | undefined;
  /** Lists all Conversations. */
  listConversations(): readonly Conversation[];
  /** Reads one Turn by ID. */
  getTurn(id: string): Turn | undefined;
  /** Lists the stable Turn tree nodes in one Conversation. */
  listTurnsByConversation(conversationId: string): readonly Turn[];
  /** Reads one immutable Block. */
  getBlock(id: string): ContextBlock | undefined;
  /** Reads existing Blocks in requested order. */
  getBlocks(ids: readonly string[]): readonly ContextBlock[];
  /** Reads one immutable Revision. */
  getRevision(id: string): ContextRevision | undefined;
  /** Lists all retained Revisions. */
  listRevisions(): readonly ContextRevision[];
  /** Reads one Run. */
  getRun(id: string): Run | undefined;
  /** Lists attempts associated with a Turn. */
  listRunsByTurn(turnId: string): readonly Run[];
  /** Reads one Execution Branch. */
  getBranch(id: string): ExecutionBranch | undefined;
  /** Lists the retained Execution graph branches for a Run. */
  listBranchesByRun(runId: string): readonly ExecutionBranch[];
  /** Reads one Model Call audit record. */
  getModelCall(id: string): ModelCall | undefined;
  /** Lists Model Calls for a Run. */
  listModelCallsByRun(runId: string): readonly ModelCall[];
  /** Reads one reusable Tool Observation. */
  getObservation(id: string): ToolObservation | undefined;
  /** Lists retained Observations. */
  listObservations(): readonly ToolObservation[];
  /** Reads one Reminder. */
  getReminder(id: string): Reminder | undefined;
  /** Lists Reminder schedules for a Run. */
  listRemindersByRun(runId: string): readonly Reminder[];
  /** Reads one Reminder Delivery audit. */
  getReminderDelivery(id: string): ReminderDelivery | undefined;
  /** Lists Reminder Deliveries associated with a Run. */
  listReminderDeliveriesByRun(runId: string): readonly ReminderDelivery[];
  /** Reads one Steer. */
  getSteer(id: string): Steer | undefined;
  /** Lists queued/applied Steers targeting a Branch. */
  listSteersByBranch(branchId: string): readonly Steer[];
  /** Reads one Safe Point. */
  getSafePoint(id: string): SafePoint | undefined;
  /** Lists durable Safe Points for a Branch. */
  listSafePointsByBranch(branchId: string): readonly SafePoint[];
  /** Lists explicit selection events, optionally for one owner. */
  listSelectionEvents(ownerId?: string): readonly SelectionAuditEvent[];
  /** Reads one immutable Prefix Checkpoint. */
  getPrefixCheckpoint(id: string): PrefixCheckpoint | undefined;
  /** Lists Prefix Checkpoints created for one Run. */
  listPrefixCheckpointsByRun(runId: string): readonly PrefixCheckpoint[];
  /** Reads one immutable Prefix Squash audit. */
  getPrefixSquash(id: string): PrefixSquashRecord | undefined;
  /** Finds an idempotent Prefix Squash request. */
  getPrefixSquashByRequestId(requestId: string): PrefixSquashRecord | undefined;
  /** Lists Prefix Squash audits created for one Run. */
  listPrefixSquashesByRun(runId: string): readonly PrefixSquashRecord[];
  /** Reads one immutable Exploration Scope opening. */
  getExplorationScope(id: string): ExplorationScope | undefined;
  /** Lists Exploration Scope openings owned by one Run. */
  listExplorationScopesByRun(runId: string): readonly ExplorationScope[];
  /** Reads the sole Closure for a Scope, when it has been closed. */
  getExplorationClosureByScope(scopeId: string): ExplorationClosure | undefined;
  /** Lists immutable Exploration Closures for one Run. */
  listExplorationClosuresByRun(runId: string): readonly ExplorationClosure[];
  /** Reads a durable idempotency binding by caller request ID. */
  getOperationRequest(requestId: string): ContextOperationRequest | undefined;
  /** Reads one immutable Context Maintenance Attempt. */
  getContextMaintenanceAttempt(
    id: string,
  ): ContextMaintenanceAttempt | undefined;
  /** Lists Maintenance Attempts for one Run. */
  listContextMaintenanceAttemptsByRun(
    runId: string,
  ): readonly ContextMaintenanceAttempt[];
  /** Reads the sole terminal record for one Maintenance Attempt. */
  getContextMaintenanceCompletion(
    attemptId: string,
  ): ContextMaintenanceCompletion | undefined;
}

/** Transactional write view. Insert rejects duplicates; update rejects missing entities. */
export interface ContextStoreTx extends ContextStoreView {
  /** Inserts a new Conversation. */
  insertConversation(value: Conversation): void;
  /** Updates mutable Conversation metadata. */
  updateConversation(value: Conversation): void;
  /** Inserts a new immutable-parent Turn. */
  insertTurn(value: Turn): void;
  /** Updates only mutable Turn selection metadata. */
  updateTurn(value: Turn): void;
  /** Inserts an immutable Context Block. */
  insertBlock(value: ContextBlock): void;
  /** Inserts an immutable Context Revision. */
  insertRevision(value: ContextRevision): void;
  /** Inserts a Run. */
  insertRun(value: Run): void;
  /** Updates Run lifecycle or explicit selection. */
  updateRun(value: Run): void;
  /** Inserts an Execution Branch. */
  insertBranch(value: ExecutionBranch): void;
  /** Advances Branch cursor/state. */
  updateBranch(value: ExecutionBranch): void;
  /** Inserts a Model Call audit. */
  insertModelCall(value: ModelCall): void;
  /** Completes or fails a Model Call. */
  updateModelCall(value: ModelCall): void;
  /** Inserts an immutable Tool Observation. */
  insertObservation(value: ToolObservation): void;
  /** Inserts a Reminder schedule. */
  insertReminder(value: Reminder): void;
  /** Updates Reminder delivery lifecycle. */
  updateReminder(value: Reminder): void;
  /** Inserts a Reminder Delivery audit. */
  insertReminderDelivery(value: ReminderDelivery): void;
  /** Links Reminder Delivery consumption or expiry. */
  updateReminderDelivery(value: ReminderDelivery): void;
  /** Inserts a queued Steer. */
  insertSteer(value: Steer): void;
  /** Marks Steer applied/cancelled. */
  updateSteer(value: Steer): void;
  /** Inserts an immutable Safe Point. */
  insertSafePoint(value: SafePoint): void;
  /** Appends an explicit selection audit event. */
  insertSelectionEvent(value: SelectionAuditEvent): void;
  /** Inserts an immutable stable Prefix Checkpoint. */
  insertPrefixCheckpoint(value: PrefixCheckpoint): void;
  /** Inserts an immutable Prefix Squash audit. */
  insertPrefixSquash(value: PrefixSquashRecord): void;
  /** Inserts one immutable Exploration Scope opening. */
  insertExplorationScope(value: ExplorationScope): void;
  /** Inserts the sole immutable Closure for an Exploration Scope. */
  insertExplorationClosure(value: ExplorationClosure): void;
  /** Binds a caller request ID to one exact operation result. */
  insertOperationRequest(value: ContextOperationRequest): void;
  /** Inserts an immutable two-stage Context Maintenance Attempt. */
  insertContextMaintenanceAttempt(value: ContextMaintenanceAttempt): void;
  /** Inserts the sole terminal record for a Maintenance Attempt. */
  insertContextMaintenanceCompletion(value: ContextMaintenanceCompletion): void;
}

/** Atomic persistence port. Failed callbacks must not commit partial mutations. */
export interface ContextStore {
  /** Runs an atomic serialized write transaction. */
  transaction<T>(fn: (tx: ContextStoreTx) => Promise<T>): Promise<T>;
  /** Runs a read after prior writes settle. */
  read<T>(fn: (view: ContextStoreView) => Promise<T>): Promise<T>;
}

/** Creates a new schema-valid empty persistence snapshot. */
export function emptyStoreSnapshot(): ContextStoreSnapshot {
  return {
    schemaVersion: 6,
    conversations: [],
    turns: [],
    blocks: [],
    revisions: [],
    runs: [],
    branches: [],
    modelCalls: [],
    observations: [],
    reminders: [],
    reminderDeliveries: [],
    steers: [],
    safePoints: [],
    selectionEvents: [],
    prefixCheckpoints: [],
    prefixSquashes: [],
    explorationScopes: [],
    explorationClosures: [],
    operationRequests: [],
    contextMaintenanceAttempts: [],
    contextMaintenanceCompletions: [],
  };
}
