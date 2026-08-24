import { isDeepStrictEqual } from "node:util";
import { ContextInvariantError, StoreConflictError } from "../errors.js";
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
import { validateBranchContextCoherence } from "../revision/context-validator.js";
import {
  emptyStoreSnapshot,
  type ContextStore,
  type ContextStoreSnapshot,
  type ContextStoreTx,
  type ContextStoreView,
} from "./context-store.js";

type MutableSnapshot = {
  -readonly [
    K in keyof ContextStoreSnapshot
  ]: ContextStoreSnapshot[K] extends readonly (infer T)[]
    ? T[]
    : ContextStoreSnapshot[K];
};

function clone<T>(value: T): T {
  return structuredClone(value);
}

function mutableClone(snapshot: ContextStoreSnapshot): MutableSnapshot {
  return clone(snapshot) as MutableSnapshot;
}

function findById<T extends { readonly id: string }>(
  values: readonly T[],
  id: string,
): T | undefined {
  const value = values.find((candidate) => candidate.id === id);
  return value === undefined ? undefined : clone(value);
}

function insert<T extends { readonly id: string }>(
  values: T[],
  value: T,
  entity: string,
): void {
  if (values.some((candidate) => candidate.id === value.id)) {
    throw new StoreConflictError(entity, value.id, "identifier already exists");
  }
  values.push(clone(value));
}

function update<T extends { readonly id: string }>(
  values: T[],
  value: T,
  entity: string,
): void {
  const index = values.findIndex((candidate) => candidate.id === value.id);
  if (index < 0) {
    throw new StoreConflictError(entity, value.id, "entity does not exist");
  }
  values[index] = clone(value);
}

function requirePrevious<T extends { readonly id: string }>(
  values: readonly T[],
  value: T,
  entity: string,
): T {
  const previous = values.find((candidate) => candidate.id === value.id);
  if (previous === undefined) {
    throw new StoreConflictError(entity, value.id, "entity does not exist");
  }
  return previous;
}

function assertImmutableFields<T extends { readonly id: string }>(
  previous: T,
  next: T,
  entity: string,
  fields: readonly (keyof T)[],
): void {
  const changed = fields.find(
    (field) => !isDeepStrictEqual(previous[field], next[field]),
  );
  if (changed !== undefined) {
    throw new StoreConflictError(
      entity,
      previous.id,
      `immutable field '${String(changed)}' changed`,
    );
  }
}

function assertStatusTransition(
  entity: string,
  id: string,
  previous: string,
  next: string,
  allowed: Readonly<Record<string, readonly string[]>>,
): void {
  if (previous !== next && !allowed[previous]?.includes(next)) {
    throw new StoreConflictError(
      entity,
      id,
      `status cannot change from ${previous} to ${next}`,
    );
  }
}

class SnapshotView implements ContextStoreView {
  public constructor(protected readonly snapshot: ContextStoreSnapshot) {}

  public getConversation(id: string): Conversation | undefined {
    return findById(this.snapshot.conversations, id);
  }
  public listConversations(): readonly Conversation[] {
    return clone(this.snapshot.conversations);
  }
  public getTurn(id: string): Turn | undefined {
    return findById(this.snapshot.turns, id);
  }
  public listTurnsByConversation(conversationId: string): readonly Turn[] {
    return clone(
      this.snapshot.turns.filter(
        (turn) => turn.conversationId === conversationId,
      ),
    );
  }
  public getBlock(id: string): ContextBlock | undefined {
    return findById(this.snapshot.blocks, id);
  }
  public getBlocks(ids: readonly string[]): readonly ContextBlock[] {
    return ids.flatMap((id) => {
      const block = this.getBlock(id);
      return block === undefined ? [] : [block];
    });
  }
  public getRevision(id: string): ContextRevision | undefined {
    return findById(this.snapshot.revisions, id);
  }
  public listRevisions(): readonly ContextRevision[] {
    return clone(this.snapshot.revisions);
  }
  public getRun(id: string): Run | undefined {
    return findById(this.snapshot.runs, id);
  }
  public listRunsByTurn(turnId: string): readonly Run[] {
    return clone(this.snapshot.runs.filter((run) => run.turnId === turnId));
  }
  public getBranch(id: string): ExecutionBranch | undefined {
    return findById(this.snapshot.branches, id);
  }
  public listBranchesByRun(runId: string): readonly ExecutionBranch[] {
    return clone(
      this.snapshot.branches.filter((branch) => branch.runId === runId),
    );
  }
  public getModelCall(id: string): ModelCall | undefined {
    return findById(this.snapshot.modelCalls, id);
  }
  public listModelCallsByRun(runId: string): readonly ModelCall[] {
    return clone(
      this.snapshot.modelCalls.filter((call) => call.runId === runId),
    );
  }
  public getObservation(id: string): ToolObservation | undefined {
    return findById(this.snapshot.observations, id);
  }
  public listObservations(): readonly ToolObservation[] {
    return clone(this.snapshot.observations);
  }
  public getReminder(id: string): Reminder | undefined {
    return findById(this.snapshot.reminders, id);
  }
  public listRemindersByRun(runId: string): readonly Reminder[] {
    return clone(
      this.snapshot.reminders.filter((reminder) => reminder.runId === runId),
    );
  }
  public getReminderDelivery(id: string): ReminderDelivery | undefined {
    return findById(this.snapshot.reminderDeliveries, id);
  }
  public listReminderDeliveriesByRun(
    runId: string,
  ): readonly ReminderDelivery[] {
    const reminderIds = new Set(
      this.snapshot.reminders
        .filter((reminder) => reminder.runId === runId)
        .map((reminder) => reminder.id),
    );
    return clone(
      this.snapshot.reminderDeliveries.filter((delivery) =>
        reminderIds.has(delivery.reminderId),
      ),
    );
  }
  public getSteer(id: string): Steer | undefined {
    return findById(this.snapshot.steers, id);
  }
  public listSteersByBranch(branchId: string): readonly Steer[] {
    return clone(
      this.snapshot.steers.filter((steer) => steer.targetBranchId === branchId),
    );
  }
  public getSafePoint(id: string): SafePoint | undefined {
    return findById(this.snapshot.safePoints, id);
  }
  public listSafePointsByBranch(branchId: string): readonly SafePoint[] {
    return clone(
      this.snapshot.safePoints.filter((point) => point.branchId === branchId),
    );
  }
  public listSelectionEvents(ownerId?: string): readonly SelectionAuditEvent[] {
    return clone(
      ownerId === undefined
        ? this.snapshot.selectionEvents
        : this.snapshot.selectionEvents.filter(
            (event) => event.ownerId === ownerId,
          ),
    );
  }
}

class SnapshotTransaction extends SnapshotView implements ContextStoreTx {
  public constructor(protected override readonly snapshot: MutableSnapshot) {
    super(snapshot);
  }

  public insertConversation(value: Conversation): void {
    insert(this.snapshot.conversations, value, "conversation");
  }
  public updateConversation(value: Conversation): void {
    const previous = requirePrevious(
      this.snapshot.conversations,
      value,
      "conversation",
    );
    assertImmutableFields(previous, value, "conversation", [
      "id",
      "mode",
      "initialContextRevisionId",
      "createdAt",
    ]);
    if (
      previous.rootTurnId !== value.rootTurnId &&
      (previous.rootTurnId !== null || value.rootTurnId === null)
    ) {
      throw new StoreConflictError(
        "conversation",
        value.id,
        "rootTurnId can only be assigned once",
      );
    }
    if (previous.rootTurnId === null && value.rootTurnId !== null) {
      const root = this.getTurn(value.rootTurnId);
      if (
        root === undefined ||
        root.conversationId !== value.id ||
        root.parentTurnId !== null
      ) {
        throw new StoreConflictError(
          "conversation",
          value.id,
          "rootTurnId must reference its real root Turn",
        );
      }
    }
    update(this.snapshot.conversations, value, "conversation");
  }
  public insertTurn(value: Turn): void {
    insert(this.snapshot.turns, value, "turn");
  }
  public updateTurn(value: Turn): void {
    const previous = requirePrevious(this.snapshot.turns, value, "turn");
    assertImmutableFields(previous, value, "turn", [
      "id",
      "conversationId",
      "parentTurnId",
      "inputBlockIds",
      "createdAt",
    ]);
    update(this.snapshot.turns, value, "turn");
  }
  public insertBlock(value: ContextBlock): void {
    insert(this.snapshot.blocks, value, "block");
  }
  public insertRevision(value: ContextRevision): void {
    insert(this.snapshot.revisions, value, "revision");
  }
  public insertRun(value: Run): void {
    insert(this.snapshot.runs, value, "run");
  }
  public updateRun(value: Run): void {
    const previous = requirePrevious(this.snapshot.runs, value, "run");
    assertImmutableFields(previous, value, "run", [
      "id",
      "turnId",
      "rootContextRevisionId",
      "createdAt",
    ]);
    assertStatusTransition("run", value.id, previous.status, value.status, {
      created: ["running", "failed", "cancelled"],
      running: ["paused", "completed", "failed", "cancelled"],
      paused: ["running", "completed", "failed", "cancelled"],
      completed: [],
      failed: [],
      cancelled: [],
    });
    const terminal =
      value.status === "completed" ||
      value.status === "failed" ||
      value.status === "cancelled";
    if (terminal !== (value.completedAt !== null)) {
      throw new StoreConflictError(
        "run",
        value.id,
        "completedAt must be present exactly for terminal status",
      );
    }
    if (
      previous.completedAt !== null &&
      previous.completedAt !== value.completedAt
    ) {
      throw new StoreConflictError(
        "run",
        value.id,
        "completedAt cannot change once assigned",
      );
    }
    if (
      (previous.status === "completed" ||
        previous.status === "failed" ||
        previous.status === "cancelled") &&
      previous.selectedBranchId !== value.selectedBranchId
    ) {
      throw new StoreConflictError(
        "run",
        value.id,
        "selectedBranchId cannot change after Run termination",
      );
    }
    if (
      (value.status === "cancelled") !==
      (value.cancellationReason !== null)
    ) {
      throw new StoreConflictError(
        "run",
        value.id,
        "cancellationReason must be present exactly for cancelled status",
      );
    }
    if (
      previous.cancellationReason !== null &&
      previous.cancellationReason !== value.cancellationReason
    ) {
      throw new StoreConflictError(
        "run",
        value.id,
        "cancellationReason cannot change once assigned",
      );
    }
    update(this.snapshot.runs, value, "run");
  }
  public insertBranch(value: ExecutionBranch): void {
    const revision = this.getRevision(value.contextRevisionId);
    if (revision !== undefined) {
      validateBranchContextCoherence(this, value, revision);
    }
    insert(this.snapshot.branches, value, "branch");
  }
  public updateBranch(value: ExecutionBranch): void {
    const previous = requirePrevious(this.snapshot.branches, value, "branch");
    assertImmutableFields(previous, value, "branch", [
      "id",
      "runId",
      "parentBranchId",
      "forkReason",
      "createdAt",
    ]);
    const revision = this.getRevision(value.contextRevisionId);
    if (revision !== undefined) {
      validateBranchContextCoherence(this, value, revision);
    }
    update(this.snapshot.branches, value, "branch");
  }
  public insertModelCall(value: ModelCall): void {
    insert(this.snapshot.modelCalls, value, "model call");
  }
  public updateModelCall(value: ModelCall): void {
    const previous = requirePrevious(
      this.snapshot.modelCalls,
      value,
      "model call",
    );
    assertImmutableFields(previous, value, "model call", [
      "id",
      "runId",
      "branchId",
      "inputContextRevisionId",
      "provider",
      "deliveredReminderIds",
      "startedAt",
    ]);
    assertStatusTransition(
      "model call",
      value.id,
      previous.status,
      value.status,
      {
        started: ["completed", "failed", "cancelled"],
        completed: [],
        failed: [],
        cancelled: [],
      },
    );
    if (
      (value.status === "cancelled") !==
      (value.cancellationReason !== null)
    ) {
      throw new StoreConflictError(
        "model call",
        value.id,
        "cancellationReason must be present exactly for cancelled status",
      );
    }
    if (
      previous.cancellationReason !== null &&
      previous.cancellationReason !== value.cancellationReason
    ) {
      throw new StoreConflictError(
        "model call",
        value.id,
        "cancellationReason cannot change once assigned",
      );
    }
    update(this.snapshot.modelCalls, value, "model call");
  }
  public insertObservation(value: ToolObservation): void {
    insert(this.snapshot.observations, value, "observation");
  }
  public insertReminder(value: Reminder): void {
    insert(this.snapshot.reminders, value, "reminder");
  }
  public updateReminder(value: Reminder): void {
    const previous = requirePrevious(
      this.snapshot.reminders,
      value,
      "reminder",
    );
    assertImmutableFields(previous, value, "reminder", [
      "id",
      "runId",
      "content",
      "authority",
      "trigger",
      "placement",
      "lifetime",
      "createdAt",
    ]);
    assertStatusTransition(
      "reminder",
      value.id,
      previous.status,
      value.status,
      {
        scheduled: ["active", "cancelled"],
        active: ["expired", "cancelled"],
        expired: [],
        cancelled: [],
      },
    );
    if (value.deliveryCount < previous.deliveryCount) {
      throw new StoreConflictError(
        "reminder",
        value.id,
        "deliveryCount cannot decrease",
      );
    }
    update(this.snapshot.reminders, value, "reminder");
  }
  public insertReminderDelivery(value: ReminderDelivery): void {
    insert(this.snapshot.reminderDeliveries, value, "reminder delivery");
  }
  public updateReminderDelivery(value: ReminderDelivery): void {
    const previous = requirePrevious(
      this.snapshot.reminderDeliveries,
      value,
      "reminder delivery",
    );
    assertImmutableFields(previous, value, "reminder delivery", [
      "id",
      "reminderId",
      "branchId",
      "blockId",
      "insertedRevisionId",
      "ordinal",
      "createdAt",
    ]);
    if (
      (previous.modelCallId !== null &&
        previous.modelCallId !== value.modelCallId) ||
      (previous.expiredRevisionId !== null &&
        previous.expiredRevisionId !== value.expiredRevisionId)
    ) {
      throw new StoreConflictError(
        "reminder delivery",
        value.id,
        "consumption and expiry links can only be assigned once",
      );
    }
    update(this.snapshot.reminderDeliveries, value, "reminder delivery");
  }
  public insertSteer(value: Steer): void {
    insert(this.snapshot.steers, value, "steer");
  }
  public updateSteer(value: Steer): void {
    const previous = requirePrevious(this.snapshot.steers, value, "steer");
    assertImmutableFields(previous, value, "steer", [
      "id",
      "runId",
      "targetBranchId",
      "content",
      "receivedAt",
    ]);
    assertStatusTransition("steer", value.id, previous.status, value.status, {
      queued: ["applied", "cancelled"],
      applied: [],
      cancelled: [],
    });
    update(this.snapshot.steers, value, "steer");
  }
  public insertSafePoint(value: SafePoint): void {
    insert(this.snapshot.safePoints, value, "safe point");
  }
  public insertSelectionEvent(value: SelectionAuditEvent): void {
    insert(this.snapshot.selectionEvents, value, "selection event");
  }
}

function requireReference(condition: boolean, message: string): void {
  if (!condition) {
    throw new ContextInvariantError(
      `Stored snapshot is inconsistent: ${message}`,
    );
  }
}

/** Verifies persisted cross-entity references before a snapshot becomes visible. */
export function validateStoreSnapshot(snapshot: ContextStoreSnapshot): void {
  requireReference(snapshot.schemaVersion === 2, "unsupported schema version");
  const ids = (values: readonly { readonly id: string }[]): Set<string> =>
    new Set(values.map((value) => value.id));
  const conversationIds = ids(snapshot.conversations);
  const turnIds = ids(snapshot.turns);
  const blockIds = ids(snapshot.blocks);
  const revisionIds = ids(snapshot.revisions);
  const runIds = ids(snapshot.runs);
  const branchIds = ids(snapshot.branches);
  const modelCallIds = ids(snapshot.modelCalls);
  const observationIds = ids(snapshot.observations);
  const reminderIds = ids(snapshot.reminders);
  const steerIds = ids(snapshot.steers);
  const safePointIds = ids(snapshot.safePoints);
  const turnsById = new Map(snapshot.turns.map((value) => [value.id, value]));
  const revisionsById = new Map(
    snapshot.revisions.map((value) => [value.id, value]),
  );
  const runsById = new Map(snapshot.runs.map((value) => [value.id, value]));
  const branchesById = new Map(
    snapshot.branches.map((value) => [value.id, value]),
  );
  const callsById = new Map(
    snapshot.modelCalls.map((value) => [value.id, value]),
  );
  const remindersById = new Map(
    snapshot.reminders.map((value) => [value.id, value]),
  );
  const toolCallIds = new Set(
    snapshot.blocks.flatMap((block) =>
      block.kind === "tool-call" ? [block.callId] : [],
    ),
  );
  const snapshotView = new SnapshotView(snapshot);

  const assertNoParentCycles = <T extends { readonly id: string }>(
    values: readonly T[],
    parentOf: (value: T) => string | null,
    label: string,
  ): void => {
    const byId = new Map(values.map((value) => [value.id, value]));
    for (const value of values) {
      const visited = new Set<string>([value.id]);
      let parentId = parentOf(value);
      while (parentId !== null) {
        requireReference(!visited.has(parentId), `${label} parent cycle`);
        visited.add(parentId);
        const parent = byId.get(parentId);
        if (parent === undefined) break;
        parentId = parentOf(parent);
      }
    }
  };

  const revisionIsInLineage = (
    targetRevisionId: string,
    cursorRevisionId: string,
  ): boolean => {
    const visited = new Set<string>();
    let cursor = revisionsById.get(cursorRevisionId);
    while (cursor !== undefined) {
      if (cursor.id === targetRevisionId) return true;
      if (visited.has(cursor.id)) return false;
      visited.add(cursor.id);
      cursor =
        cursor.parentRevisionId === null
          ? undefined
          : revisionsById.get(cursor.parentRevisionId);
    }
    return false;
  };

  const allCollections: ReadonlyArray<readonly { readonly id: string }[]> = [
    snapshot.conversations,
    snapshot.turns,
    snapshot.blocks,
    snapshot.revisions,
    snapshot.runs,
    snapshot.branches,
    snapshot.modelCalls,
    snapshot.observations,
    snapshot.reminders,
    snapshot.reminderDeliveries,
    snapshot.steers,
    snapshot.safePoints,
    snapshot.selectionEvents,
  ];
  for (const collection of allCollections) {
    requireReference(
      ids(collection).size === collection.length,
      "duplicate entity identifier",
    );
  }

  for (const conversation of snapshot.conversations) {
    requireReference(
      revisionIds.has(conversation.initialContextRevisionId),
      "conversation initial revision missing",
    );
    requireReference(
      conversation.rootTurnId === null || turnIds.has(conversation.rootTurnId),
      "conversation root turn missing",
    );
    requireReference(
      conversation.rootTurnId === null ||
        turnsById.get(conversation.rootTurnId)?.conversationId ===
          conversation.id,
      "conversation root turn belongs to another conversation",
    );
    const turns = snapshot.turns.filter(
      (turn) => turn.conversationId === conversation.id,
    );
    const roots = turns.filter((turn) => turn.parentTurnId === null);
    requireReference(
      turns.length === 0
        ? conversation.rootTurnId === null
        : roots.length === 1 && roots[0]?.id === conversation.rootTurnId,
      "conversation must name its sole real root Turn",
    );
  }
  assertNoParentCycles(snapshot.turns, (turn) => turn.parentTurnId, "turn");
  for (const turn of snapshot.turns) {
    requireReference(
      conversationIds.has(turn.conversationId),
      "turn conversation missing",
    );
    requireReference(
      turn.parentTurnId === null || turnIds.has(turn.parentTurnId),
      "turn parent missing",
    );
    requireReference(
      turn.parentTurnId === null ||
        turnsById.get(turn.parentTurnId)?.conversationId ===
          turn.conversationId,
      "turn parent belongs to another conversation",
    );
    requireReference(
      turn.inputBlockIds.every((id) => blockIds.has(id)),
      "turn input block missing",
    );
    requireReference(
      turn.selectedRunId === null || runIds.has(turn.selectedRunId),
      "selected run missing",
    );
    requireReference(
      turn.selectedRunId === null ||
        runsById.get(turn.selectedRunId)?.turnId === turn.id,
      "selected run belongs to another turn",
    );
  }
  for (const revision of snapshot.revisions) {
    requireReference(
      revision.parentRevisionId === null ||
        revisionIds.has(revision.parentRevisionId),
      "revision parent missing",
    );
    requireReference(
      revision.blockIds.every((id) => blockIds.has(id)),
      "revision block missing",
    );
    requireReference(
      new Set(revision.blockIds).size === revision.blockIds.length,
      "revision contains duplicate block IDs",
    );
    const visited = new Set<string>([revision.id]);
    let parentId = revision.parentRevisionId;
    while (parentId !== null) {
      requireReference(!visited.has(parentId), "revision ancestry cycle");
      visited.add(parentId);
      parentId = revisionsById.get(parentId)?.parentRevisionId ?? null;
    }
  }
  for (const run of snapshot.runs) {
    requireReference(turnIds.has(run.turnId), "run turn missing");
    requireReference(
      revisionIds.has(run.rootContextRevisionId),
      "run root revision missing",
    );
    requireReference(
      run.selectedBranchId === null || branchIds.has(run.selectedBranchId),
      "selected branch missing",
    );
    requireReference(
      run.selectedBranchId === null ||
        branchesById.get(run.selectedBranchId)?.runId === run.id,
      "selected branch belongs to another run",
    );
    const terminal =
      run.status === "completed" ||
      run.status === "failed" ||
      run.status === "cancelled";
    requireReference(
      terminal === (run.completedAt !== null),
      "run completion timestamp does not match terminal status",
    );
    requireReference(
      run.status === "cancelled"
        ? typeof run.cancellationReason === "string"
        : run.cancellationReason === null,
      "run cancellation reason does not match cancelled status",
    );
    const selectedBranch =
      run.selectedBranchId === null
        ? undefined
        : branchesById.get(run.selectedBranchId);
    if (run.status === "completed") {
      requireReference(
        selectedBranch?.runId === run.id &&
          selectedBranch.state.kind === "completed",
        "completed run must select its completed Branch",
      );
    }
    if (run.status === "failed" && selectedBranch !== undefined) {
      requireReference(
        selectedBranch.state.kind === "failed",
        "failed run cannot select a non-failed Branch",
      );
    }
  }
  for (const branch of snapshot.branches) {
    requireReference(runIds.has(branch.runId), "branch run missing");
    requireReference(
      revisionIds.has(branch.contextRevisionId),
      "branch context missing",
    );
    requireReference(
      branch.parentBranchId === null || branchIds.has(branch.parentBranchId),
      "branch parent missing",
    );
    requireReference(
      branch.parentBranchId === null ||
        branchesById.get(branch.parentBranchId)?.runId === branch.runId,
      "branch parent belongs to another run",
    );
    const revision = revisionsById.get(branch.contextRevisionId);
    if (revision !== undefined) {
      validateBranchContextCoherence(snapshotView, branch, revision);
    }
  }
  assertNoParentCycles(
    snapshot.branches,
    (branch) => branch.parentBranchId,
    "branch",
  );
  for (const call of snapshot.modelCalls) {
    requireReference(
      runIds.has(call.runId) && branchIds.has(call.branchId),
      "model call owner missing",
    );
    requireReference(
      revisionIds.has(call.inputContextRevisionId),
      "model call input missing",
    );
    requireReference(
      call.outputBlockIds.every((id) => blockIds.has(id)),
      "model output block missing",
    );
    requireReference(
      call.outputContextRevisionId === null ||
        revisionIds.has(call.outputContextRevisionId),
      "model output revision missing",
    );
    requireReference(
      call.completionSafePointId === null ||
        safePointIds.has(call.completionSafePointId),
      "model completion safe point missing",
    );
    requireReference(
      branchesById.get(call.branchId)?.runId === call.runId,
      "model call branch/run mismatch",
    );
    if (call.status === "started") {
      requireReference(
        call.failure === null &&
          call.cancellationReason === null &&
          call.outputContextRevisionId === null &&
          call.completionSafePointId === null &&
          call.completedAt === null,
        "started model call contains terminal metadata",
      );
    } else if (call.status === "completed") {
      const point =
        call.completionSafePointId === null
          ? undefined
          : snapshot.safePoints.find(
              (candidate) => candidate.id === call.completionSafePointId,
            );
      requireReference(
        call.failure === null &&
          call.cancellationReason === null &&
          call.outputContextRevisionId !== null &&
          point?.branchId === call.branchId &&
          point.runId === call.runId &&
          point.kind === "after-model-output" &&
          call.completedAt !== null,
        "completed model call is missing exact completion metadata",
      );
    } else if (call.status === "failed") {
      requireReference(
        call.failure !== null &&
          call.cancellationReason === null &&
          call.outputContextRevisionId === null &&
          call.completionSafePointId === null &&
          call.completedAt !== null,
        "failed model call has inconsistent terminal metadata",
      );
    } else {
      requireReference(
        call.failure === null &&
          typeof call.cancellationReason === "string" &&
          call.outputContextRevisionId === null &&
          call.completionSafePointId === null &&
          call.completedAt !== null,
        "cancelled model call has inconsistent terminal metadata",
      );
    }
  }
  for (const observation of snapshot.observations) {
    if (observation.provenance.kind === "replayed") {
      requireReference(
        runIds.has(observation.provenance.sourceRunId),
        "replayed observation run missing",
      );
      requireReference(
        toolCallIds.has(observation.provenance.sourceCallId),
        "replayed observation call missing",
      );
    }
  }
  for (const reminder of snapshot.reminders) {
    requireReference(runIds.has(reminder.runId), "reminder run missing");
    const deliveries = snapshot.reminderDeliveries.filter(
      (delivery) => delivery.reminderId === reminder.id,
    );
    requireReference(
      reminder.deliveryCount === deliveries.length,
      "reminder deliveryCount does not match durable deliveries",
    );
    requireReference(
      reminder.status !== "scheduled" || deliveries.length === 0,
      "scheduled reminder already has a delivery",
    );
  }
  for (const delivery of snapshot.reminderDeliveries) {
    requireReference(
      reminderIds.has(delivery.reminderId),
      "delivery reminder missing",
    );
    requireReference(
      branchIds.has(delivery.branchId),
      "delivery branch missing",
    );
    requireReference(blockIds.has(delivery.blockId), "delivery block missing");
    requireReference(
      revisionIds.has(delivery.insertedRevisionId),
      "delivery revision missing",
    );
    requireReference(
      delivery.modelCallId === null || modelCallIds.has(delivery.modelCallId),
      "delivery call missing",
    );
    requireReference(
      delivery.expiredRevisionId === null ||
        revisionIds.has(delivery.expiredRevisionId),
      "delivery expiry revision missing",
    );
    const reminder = remindersById.get(delivery.reminderId);
    const branch = branchesById.get(delivery.branchId);
    const inserted = revisionsById.get(delivery.insertedRevisionId);
    requireReference(
      reminder?.runId === branch?.runId,
      "delivery branch/reminder run mismatch",
    );
    requireReference(
      inserted?.blockIds.includes(delivery.blockId) === true,
      "delivery block absent from revision",
    );
    requireReference(
      branch !== undefined &&
        revisionIsInLineage(
          delivery.insertedRevisionId,
          branch.contextRevisionId,
        ),
      "delivery revision is outside the consuming Branch lineage",
    );
    requireReference(
      delivery.modelCallId === null ||
        callsById.get(delivery.modelCallId)?.branchId === delivery.branchId,
      "delivery model call belongs to another branch",
    );
  }
  for (const steer of snapshot.steers) {
    requireReference(
      runIds.has(steer.runId) && branchIds.has(steer.targetBranchId),
      "steer owner missing",
    );
    requireReference(
      steer.appliedAtSafePointId === null ||
        safePointIds.has(steer.appliedAtSafePointId),
      "steer safe point missing",
    );
    requireReference(
      branchesById.get(steer.targetBranchId)?.runId === steer.runId,
      "steer branch/run mismatch",
    );
    const appliedPoint =
      steer.appliedAtSafePointId === null
        ? undefined
        : snapshot.safePoints.find(
            (point) => point.id === steer.appliedAtSafePointId,
          );
    const steerBlocks = snapshot.blocks.filter(
      (block) => block.kind === "steer" && block.steerId === steer.id,
    );
    const branch = branchesById.get(steer.targetBranchId);
    const blockIsReachable = steerBlocks.some((block) =>
      snapshot.revisions.some(
        (revision) =>
          revision.blockIds.includes(block.id) &&
          branch !== undefined &&
          revisionIsInLineage(revision.id, branch.contextRevisionId),
      ),
    );
    requireReference(
      steer.status === "applied"
        ? steer.appliedAt !== null &&
            appliedPoint?.branchId === steer.targetBranchId &&
            appliedPoint.runId === steer.runId &&
            steerBlocks.length === 1 &&
            blockIsReachable
        : steer.appliedAt === null &&
            steer.appliedAtSafePointId === null &&
            steerBlocks.length === 0,
      "steer application metadata does not match its Branch and Run",
    );
  }
  for (const point of snapshot.safePoints) {
    requireReference(
      runIds.has(point.runId) && branchIds.has(point.branchId),
      "safe point owner missing",
    );
    requireReference(
      revisionIds.has(point.contextRevisionId),
      "safe point context missing",
    );
    requireReference(
      branchesById.get(point.branchId)?.runId === point.runId,
      "safe point branch/run mismatch",
    );
    const branch = branchesById.get(point.branchId);
    requireReference(
      branch !== undefined &&
        revisionIsInLineage(point.contextRevisionId, branch.contextRevisionId),
      "safe point context is outside the Branch Context lineage",
    );
  }
  for (const block of snapshot.blocks) {
    if (block.kind === "user-message" && block.origin.kind === "turn-input") {
      requireReference(
        turnIds.has(block.origin.turnId),
        "user block turn missing",
      );
    } else if (
      block.kind === "assistant-message" ||
      block.kind === "tool-call"
    ) {
      requireReference(
        modelCallIds.has(block.origin.modelCallId),
        "model output block call missing",
      );
    } else if (block.kind === "tool-result") {
      requireReference(
        observationIds.has(block.observationId),
        "tool result observation missing",
      );
      requireReference(
        branchIds.has(block.origin.branchId),
        "tool result branch missing",
      );
    } else if (block.kind === "steer") {
      requireReference(
        steerIds.has(block.steerId),
        "steer block entity missing",
      );
      requireReference(
        safePointIds.has(block.origin.safePointId),
        "steer block safe point missing",
      );
    } else if (block.kind === "reminder") {
      requireReference(
        reminderIds.has(block.reminderId),
        "reminder block entity missing",
      );
      requireReference(
        snapshot.reminderDeliveries.some(
          (delivery) =>
            delivery.reminderId === block.reminderId &&
            delivery.blockId === block.id,
        ),
        "reminder block delivery missing",
      );
    } else if (block.kind === "historical-summary") {
      requireReference(
        revisionIds.has(block.origin.sourceRevisionId),
        "summary source revision missing",
      );
      requireReference(
        block.origin.generatorModelCallId === null ||
          modelCallIds.has(block.origin.generatorModelCallId),
        "summary generator call missing",
      );
      requireReference(
        block.coveredBlockIds.every((id) => blockIds.has(id)),
        "summary covered block missing",
      );
    }
  }
  for (const event of snapshot.selectionEvents) {
    if (event.kind === "run-selected") {
      requireReference(
        turnIds.has(event.ownerId) && runIds.has(event.selectedId),
        "run selection reference missing",
      );
      requireReference(
        runsById.get(event.selectedId)?.turnId === event.ownerId &&
          (event.previousSelectedId === null ||
            runsById.get(event.previousSelectedId)?.turnId === event.ownerId),
        "run selection belongs to another Turn",
      );
    } else {
      requireReference(
        runIds.has(event.ownerId) && branchIds.has(event.selectedId),
        "branch selection reference missing",
      );
      requireReference(
        branchesById.get(event.selectedId)?.runId === event.ownerId &&
          (event.previousSelectedId === null ||
            branchesById.get(event.previousSelectedId)?.runId ===
              event.ownerId),
        "branch selection belongs to another Run",
      );
    }
  }
}

/** Transactional in-memory store with copy-on-commit rollback semantics. */
export class InMemoryContextStore implements ContextStore {
  private current: ContextStoreSnapshot;
  private queue: Promise<void> = Promise.resolve();

  public constructor(initial: ContextStoreSnapshot = emptyStoreSnapshot()) {
    validateStoreSnapshot(initial);
    this.current = clone(initial);
  }

  protected async persistBeforeCommit(
    snapshot: ContextStoreSnapshot,
  ): Promise<void> {
    void snapshot;
  }

  /** Runs a serialized copy-on-commit transaction and rolls back on any failure. */
  public async transaction<T>(
    fn: (tx: ContextStoreTx) => Promise<T>,
  ): Promise<T> {
    let resolveResult!: (value: T | PromiseLike<T>) => void;
    let rejectResult!: (reason?: unknown) => void;
    const result = new Promise<T>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    this.queue = this.queue
      .then(async () => {
        try {
          const candidate = mutableClone(this.current);
          const value = await fn(new SnapshotTransaction(candidate));
          validateStoreSnapshot(candidate);
          await this.persistBeforeCommit(candidate);
          this.current = clone(candidate);
          resolveResult(clone(value));
        } catch (error) {
          rejectResult(error);
        }
      })
      .catch(() => undefined);
    return result;
  }

  /** Waits for prior writes and executes against an isolated read view. */
  public async read<T>(fn: (view: ContextStoreView) => Promise<T>): Promise<T> {
    await this.queue;
    return fn(new SnapshotView(this.current));
  }

  /** Returns an isolated snapshot for persistence tests and adapters. */
  public async exportSnapshot(): Promise<ContextStoreSnapshot> {
    await this.queue;
    return clone(this.current);
  }
}
