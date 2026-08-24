import type { ContextBlock } from "../model/block.js";
import type { ContextRevision } from "../model/context-revision.js";
import type { Conversation, Turn } from "../model/conversation.js";
import type {
  ExecutionBranch,
  ModelCall,
  Run,
  SelectionAuditEvent,
} from "../model/execution.js";
import type { Reminder, ReminderDelivery } from "../model/reminder.js";
import type { SafePoint, Steer } from "../model/steer.js";
import type { ToolObservation } from "../model/tool-observation.js";

/** Serialized adapter state. Domain services never depend on this physical layout. */
export interface ContextStoreSnapshot {
  readonly schemaVersion: 1;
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
    schemaVersion: 1,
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
  };
}
