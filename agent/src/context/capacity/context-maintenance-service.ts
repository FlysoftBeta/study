import { isDeepStrictEqual } from "node:util";
import {
  ContextInvariantError,
  ContextMaintenanceStaleError,
  EntityNotFoundError,
  InvalidRunStateTransitionError,
  StoreConflictError,
} from "../errors.js";
import type { ContextBlock } from "../model/block.js";
import type {
  ContextMaintenanceAttempt,
  ContextMaintenanceCancellationReason,
  ContextMaintenanceCompletion,
} from "../model/context-maintenance.js";
import type { ExecutionBranch, SerializedError } from "../model/execution.js";
import type {
  Clock,
  ContextMaintenanceAttemptId,
  ExecutionBranchId,
  IdGenerator,
  ReminderId,
} from "../model/ids.js";
import type { SafePoint } from "../model/steer.js";
import type { GenericContextRenderer } from "../provider/generic-context-renderer.js";
import type { CompactionSource } from "../provider/compaction-source.js";
import type { ContextEditor } from "../revision/context-editor.js";
import { isRevisionAncestor } from "../revision/revision-lineage.js";
import type { BranchOperationCoordinator } from "../runtime/branch-operation-coordinator.js";
import { ReminderScheduler } from "../runtime/reminder-scheduler.js";
import { transition } from "../runtime/run-state-machine.js";
import { SteerQueue } from "../runtime/steer-queue.js";
import type { ContextStore, ContextStoreView } from "../store/context-store.js";
import { canonicalJson } from "../tool/request-fingerprint.js";
import {
  type ContextCapacityPolicy,
  validateContextCapacityPolicy,
} from "./context-capacity-policy.js";
import {
  planContextCompaction,
  type CompactionPlanResult,
} from "./compaction-planner.js";
import type { ContextMeasurement, ContextSizer } from "./context-sizer.js";
import type { CompactBranchResult } from "../runtime/run-executor.js";

/** Maximum UTF-8 payload accepted from an automatic summary generator. */
export const MAX_COMPACTION_SUMMARY_BYTES = 64 * 1024;

/** Persisted first-phase decision plus an ephemeral resolved source projection. */
export type ContextMaintenanceDecision =
  | {
      readonly kind: "not-needed";
      readonly attempt: ContextMaintenanceAttempt;
      readonly measurement: ContextMeasurement;
    }
  | {
      readonly kind: "blocked";
      readonly attempt: ContextMaintenanceAttempt;
      readonly reason: string;
      readonly measurement: ContextMeasurement;
    }
  | {
      readonly kind: "planned";
      readonly attempt: ContextMaintenanceAttempt;
      readonly source: CompactionSource;
      readonly targetUnits: number;
      readonly measurement: ContextMeasurement;
    };

/**
 * Persists maintenance intent before summary generation, then validates the
 * exact optimistic source again when atomically committing Compaction.
 */
export class ContextMaintenanceService {
  private readonly reminders = new ReminderScheduler();
  private readonly steers = new SteerQueue();

  public constructor(
    private readonly store: ContextStore,
    private readonly editor: ContextEditor,
    private readonly renderer: GenericContextRenderer,
    private readonly sizer: ContextSizer,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    private readonly coordinator: BranchOperationCoordinator,
  ) {}

  /** Measures one exact stable cursor and seals its deterministic plan. */
  public async begin(input: {
    readonly branchId: ExecutionBranchId;
    readonly policy: ContextCapacityPolicy;
    readonly requestId: string;
  }): Promise<ContextMaintenanceDecision> {
    const policy = validateContextCapacityPolicy(input.policy);
    validateRequestId(input.requestId);
    const fingerprint = canonicalJson({ branchId: input.branchId, policy });
    const prior = await this.store.read(async (view) =>
      view.getOperationRequest(input.requestId),
    );
    if (prior !== undefined) {
      assertBeginRequest(prior, fingerprint);
      return this.reconstructDecision(prior.resultEntityId);
    }

    return this.coordinator.runExclusive(input.branchId, async () => {
      const branch = await this.store.read(async (view) =>
        requireEntity(view.getBranch(input.branchId), "branch", input.branchId),
      );
      await this.assertMaintainableBranch(branch);
      const revision = await this.store.read(async (view) =>
        requireEntity(
          view.getRevision(branch.contextRevisionId),
          "revision",
          branch.contextRevisionId,
        ),
      );
      const blocks = await this.store.read(async (view) =>
        revision.blockIds.map((id) =>
          requireEntity(view.getBlock(id), "block", id),
        ),
      );
      const messages = await this.renderer.materialize(revision.id);
      const measurement = await this.sizer.measure({
        revisionId: revision.id,
        messages,
        blocks,
      });
      assertMeasurement(measurement, blocks, this.sizer.id);
      const plan = planContextCompaction({ blocks, measurement, policy });
      const attempt = await this.store.transaction(async (tx) => {
        const concurrentPrior = tx.getOperationRequest(input.requestId);
        if (concurrentPrior !== undefined) {
          assertBeginRequest(concurrentPrior, fingerprint);
          return requireEntity(
            tx.getContextMaintenanceAttempt(concurrentPrior.resultEntityId),
            "context maintenance attempt",
            concurrentPrior.resultEntityId,
          );
        }
        const current = requireEntity(
          tx.getBranch(branch.id),
          "branch",
          branch.id,
        );
        if (
          current.contextRevisionId !== branch.contextRevisionId ||
          canonicalJson(current.state) !== canonicalJson(branch.state) ||
          canonicalJson(current.disposition) !==
            canonicalJson(branch.disposition)
        ) {
          throw new StoreConflictError(
            "branch",
            branch.id,
            "Context changed during maintenance planning",
          );
        }
        const attempt = createAttempt(
          this.ids.next("maintenance-attempt") as ContextMaintenanceAttemptId,
          input.requestId,
          current,
          policy,
          measurement,
          plan,
          this.clock.now(),
        );
        tx.insertContextMaintenanceAttempt(attempt);
        tx.insertOperationRequest({
          requestId: input.requestId,
          operationKind: "context-maintenance-begin",
          inputFingerprint: fingerprint,
          resultEntityId: attempt.id,
          createdAt: this.clock.now(),
        });
        if (attempt.plan.kind === "not-needed") {
          tx.insertContextMaintenanceCompletion({
            attemptId: attempt.id,
            status: "completed",
            generatorIdentity: null,
            summaryBlockId: null,
            resultRevisionId: null,
            failure: null,
            completedAt: this.clock.now(),
          });
        } else if (attempt.plan.kind === "blocked") {
          tx.insertContextMaintenanceCompletion({
            attemptId: attempt.id,
            status: "cancelled",
            generatorIdentity: null,
            summaryBlockId: null,
            resultRevisionId: null,
            failure: null,
            completedAt: this.clock.now(),
          });
        }
        return attempt;
      });
      return this.decision(attempt);
    });
  }

  /** Atomically commits a fresh summary only if the exact source still matches. */
  public async commit(input: {
    readonly attemptId: ContextMaintenanceAttemptId;
    readonly summary: string;
    readonly generatorIdentity: string;
  }): Promise<CompactBranchResult> {
    const summary = validateSummary(input.summary);
    if (input.generatorIdentity.trim().length === 0) {
      throw new ContextInvariantError("generatorIdentity must be non-empty.");
    }
    const attempt = await this.store.read(async (view) =>
      requireEntity(
        view.getContextMaintenanceAttempt(input.attemptId),
        "context maintenance attempt",
        input.attemptId,
      ),
    );
    return this.coordinator.runExclusive(attempt.branchId, () =>
      this.store.transaction(async (tx) => {
        const stored = requireEntity(
          tx.getContextMaintenanceAttempt(attempt.id),
          "context maintenance attempt",
          attempt.id,
        );
        const completion = tx.getContextMaintenanceCompletion(stored.id);
        if (completion !== undefined) {
          if (
            completion.status !== "completed" ||
            completion.generatorIdentity !== input.generatorIdentity ||
            completion.summaryBlockId === null ||
            completion.resultRevisionId === null
          ) {
            throw new StoreConflictError(
              "context maintenance attempt",
              stored.id,
              "Attempt already has a different Completion",
            );
          }
          const summaryBlock = requireEntity(
            tx.getBlock(completion.summaryBlockId),
            "summary block",
            completion.summaryBlockId,
          );
          if (
            summaryBlock.kind !== "historical-summary" ||
            summaryBlock.content !== summary
          ) {
            throw new StoreConflictError(
              "context maintenance attempt",
              stored.id,
              "Attempt already committed a different summary",
            );
          }
          return reconstructCompactResult(tx, stored, completion);
        }
        if (stored.plan.kind !== "compaction") {
          throw new StoreConflictError(
            "context maintenance attempt",
            stored.id,
            `plan is ${stored.plan.kind}`,
          );
        }
        const branch = requireEntity(
          tx.getBranch(stored.branchId),
          "branch",
          stored.branchId,
        );
        assertBranchCanCommit(branch, stored);
        const revision = requireEntity(
          tx.getRevision(stored.sourceRevisionId),
          "revision",
          stored.sourceRevisionId,
        );
        const from = revision.blockIds.indexOf(stored.plan.range.fromBlockId);
        const through = revision.blockIds.indexOf(
          stored.plan.range.throughBlockId,
        );
        if (
          from < 0 ||
          through < from ||
          !isDeepStrictEqual(
            revision.blockIds.slice(from, through + 1),
            stored.plan.sourceBlockIds,
          )
        ) {
          throw new ContextMaintenanceStaleError(stored.id, branch.id);
        }
        const compaction = this.editor.compactInTransaction(tx, {
          baseRevisionId: revision.id,
          range: stored.plan.range,
          summary: { content: summary },
        });
        let currentBranch: ExecutionBranch = {
          ...branch,
          contextRevisionId: compaction.id,
        };
        tx.updateBranch(currentBranch);
        const deliveredReminderIds: ReminderId[] = [];
        const due = this.reminders.due(tx.listRemindersByRun(branch.runId), {
          kind: "after-compaction",
        });
        if (due.length > 0) {
          const delivered = this.editor.deliverRemindersInTransaction(tx, {
            baseRevisionId: currentBranch.contextRevisionId,
            branchId: currentBranch.id,
            reminderIds: due.map((reminder) => reminder.id),
          });
          currentBranch = {
            ...currentBranch,
            contextRevisionId: delivered.revision.id,
          };
          tx.updateBranch(currentBranch);
          deliveredReminderIds.push(
            ...delivered.deliveries.map((delivery) => delivery.reminderId),
          );
        }
        const point: SafePoint = {
          id: this.ids.next("safepoint"),
          runId: branch.runId,
          branchId: branch.id,
          contextRevisionId: currentBranch.contextRevisionId,
          kind: "after-compaction",
          createdAt: this.clock.now(),
        };
        tx.insertSafePoint(point);
        for (const steer of this.steers.pending(
          tx.listSteersByBranch(branch.id),
        )) {
          const steerRevision = this.editor.applySteerInTransaction(tx, {
            baseRevisionId: currentBranch.contextRevisionId,
            steerId: steer.id,
            safePointId: point.id,
          });
          currentBranch = {
            ...currentBranch,
            contextRevisionId: steerRevision.id,
            state: transition(currentBranch.state, {
              kind: "steer-applied",
              steerId: steer.id,
            }),
          };
          tx.updateBranch(currentBranch);
        }
        if (compaction.operation.kind !== "compaction") {
          throw new ContextInvariantError(
            "Maintenance editor did not create a Compaction operation.",
          );
        }
        tx.insertContextMaintenanceCompletion({
          attemptId: stored.id,
          status: "completed",
          generatorIdentity: input.generatorIdentity,
          summaryBlockId: compaction.operation.summaryBlockId,
          resultRevisionId: compaction.id,
          failure: null,
          completedAt: this.clock.now(),
        });
        const currentRevision = requireEntity(
          tx.getRevision(currentBranch.contextRevisionId),
          "revision",
          currentBranch.contextRevisionId,
        );
        return {
          compactionRevision: compaction,
          branch: currentBranch,
          currentRevision,
          deliveredReminderIds,
        };
      }),
    );
  }

  /** Seals generator failure/cancellation without changing Branch Context. */
  public async fail(input: {
    readonly attemptId: ContextMaintenanceAttemptId;
    readonly error: SerializedError;
  }): Promise<void> {
    const attempt = await this.store.read(async (view) =>
      requireEntity(
        view.getContextMaintenanceAttempt(input.attemptId),
        "context maintenance attempt",
        input.attemptId,
      ),
    );
    await this.coordinator.runExclusive(attempt.branchId, () =>
      this.store.transaction(async (tx) => {
        const existing = tx.getContextMaintenanceCompletion(attempt.id);
        const status = isCancellation(input.error) ? "cancelled" : "failed";
        if (existing !== undefined) {
          if (
            existing.status === status &&
            canonicalJson(existing.failure) === canonicalJson(input.error)
          ) {
            return;
          }
          throw new StoreConflictError(
            "context maintenance attempt",
            attempt.id,
            "Attempt already has a different Completion",
          );
        }
        if (attempt.plan.kind !== "compaction") {
          throw new StoreConflictError(
            "context maintenance attempt",
            attempt.id,
            `cannot fail a sealed ${attempt.plan.kind} decision`,
          );
        }
        tx.insertContextMaintenanceCompletion({
          attemptId: attempt.id,
          status,
          generatorIdentity: null,
          summaryBlockId: null,
          resultRevisionId: null,
          failure: structuredClone(input.error),
          completedAt: this.clock.now(),
        });
      }),
    );
  }

  /** Seals a planned Attempt that Runtime deliberately stops before generation. */
  public async cancel(input: {
    readonly attemptId: ContextMaintenanceAttemptId;
    readonly reason: ContextMaintenanceCancellationReason;
  }): Promise<void> {
    const attempt = await this.store.read(async (view) =>
      requireEntity(
        view.getContextMaintenanceAttempt(input.attemptId),
        "context maintenance attempt",
        input.attemptId,
      ),
    );
    const failure = maintenanceCancellation(input.reason);
    await this.coordinator.runExclusive(attempt.branchId, () =>
      this.store.transaction(async (tx) => {
        const existing = tx.getContextMaintenanceCompletion(attempt.id);
        if (existing !== undefined) {
          if (
            existing.status === "cancelled" &&
            canonicalJson(existing.failure) === canonicalJson(failure)
          ) {
            return;
          }
          throw new StoreConflictError(
            "context maintenance attempt",
            attempt.id,
            "Attempt already has a different Completion",
          );
        }
        if (attempt.plan.kind !== "compaction") {
          throw new StoreConflictError(
            "context maintenance attempt",
            attempt.id,
            `cannot cancel a sealed ${attempt.plan.kind} decision`,
          );
        }
        tx.insertContextMaintenanceCompletion({
          attemptId: attempt.id,
          status: "cancelled",
          generatorIdentity: null,
          summaryBlockId: null,
          resultRevisionId: null,
          failure,
          completedAt: this.clock.now(),
        });
      }),
    );
  }

  private async reconstructDecision(
    attemptId: string,
  ): Promise<ContextMaintenanceDecision> {
    const attempt = await this.store.read(async (view) =>
      requireEntity(
        view.getContextMaintenanceAttempt(attemptId),
        "context maintenance attempt",
        attemptId,
      ),
    );
    return this.decision(attempt);
  }

  private async decision(
    attempt: ContextMaintenanceAttempt,
  ): Promise<ContextMaintenanceDecision> {
    if (attempt.plan.kind === "not-needed") {
      return { kind: "not-needed", attempt, measurement: attempt.measurement };
    }
    if (attempt.plan.kind === "blocked") {
      return {
        kind: "blocked",
        attempt,
        reason: attempt.plan.reason,
        measurement: attempt.measurement,
      };
    }
    return {
      kind: "planned",
      attempt,
      source: await this.renderer.projectRange(
        attempt.sourceRevisionId,
        attempt.plan.sourceBlockIds,
      ),
      targetUnits: attempt.policy.targetAfterCompactionUnits,
      measurement: attempt.measurement,
    };
  }

  private async assertMaintainableBranch(
    branch: ExecutionBranch,
  ): Promise<void> {
    await this.store.read(async (view) => {
      const run = requireEntity(view.getRun(branch.runId), "run", branch.runId);
      if (
        (run.status !== "running" && run.status !== "paused") ||
        branch.disposition.kind !== "active"
      ) {
        throw new StoreConflictError(
          "branch",
          branch.id,
          "Context maintenance requires an active Branch and Run",
        );
      }
    });
    if (
      branch.state.kind === "model-streaming" ||
      branch.state.kind === "tool-pending" ||
      branch.state.kind === "tool-running" ||
      branch.state.kind === "completed" ||
      branch.state.kind === "failed"
    ) {
      throw new InvalidRunStateTransitionError(
        branch.state.kind,
        "context-maintenance",
      );
    }
  }
}

function createAttempt(
  id: ContextMaintenanceAttemptId,
  requestId: string,
  branch: ExecutionBranch,
  policy: ContextCapacityPolicy,
  measurement: ContextMeasurement,
  plan: CompactionPlanResult,
  createdAt: number,
): ContextMaintenanceAttempt {
  return {
    id,
    requestId,
    runId: branch.runId,
    branchId: branch.id,
    sourceRevisionId: branch.contextRevisionId,
    policy,
    measurement,
    plan:
      plan.kind === "planned"
        ? {
            kind: "compaction",
            range: plan.range,
            sourceBlockIds: plan.sourceBlockIds,
          }
        : plan.kind === "blocked"
          ? { kind: "blocked", reason: plan.reason }
          : { kind: "not-needed" },
    createdAt,
  };
}

function assertBranchCanCommit(
  branch: ExecutionBranch,
  attempt: ContextMaintenanceAttempt,
): void {
  if (
    branch.contextRevisionId !== attempt.sourceRevisionId ||
    branch.disposition.kind !== "active"
  ) {
    throw new ContextMaintenanceStaleError(attempt.id, branch.id);
  }
  if (
    branch.state.kind === "model-streaming" ||
    branch.state.kind === "tool-pending" ||
    branch.state.kind === "tool-running" ||
    branch.state.kind === "completed" ||
    branch.state.kind === "failed"
  ) {
    throw new ContextMaintenanceStaleError(attempt.id, branch.id);
  }
}

function reconstructCompactResult(
  view: ContextStoreView,
  attempt: ContextMaintenanceAttempt,
  completion: ContextMaintenanceCompletion,
): CompactBranchResult {
  if (completion.resultRevisionId === null) {
    throw new ContextInvariantError(
      "Completed maintenance is missing its result Revision.",
    );
  }
  const branch = requireEntity(
    view.getBranch(attempt.branchId),
    "branch",
    attempt.branchId,
  );
  const compactionRevision = requireEntity(
    view.getRevision(completion.resultRevisionId),
    "revision",
    completion.resultRevisionId,
  );
  const currentRevision = requireEntity(
    view.getRevision(branch.contextRevisionId),
    "revision",
    branch.contextRevisionId,
  );
  const deliveredReminderIds = view
    .listReminderDeliveriesByRun(attempt.runId)
    .filter(
      (delivery) =>
        delivery.branchId === attempt.branchId &&
        isRevisionAncestor(
          view,
          compactionRevision.id,
          delivery.insertedRevisionId,
        ) &&
        isRevisionAncestor(
          view,
          delivery.insertedRevisionId,
          branch.contextRevisionId,
        ),
    )
    .map((delivery) => delivery.reminderId);
  return {
    compactionRevision,
    branch,
    currentRevision,
    deliveredReminderIds,
  };
}

function assertMeasurement(
  measurement: ContextMeasurement,
  blocks: readonly ContextBlock[],
  expectedSizerId: string,
): void {
  if (
    measurement.sizerId !== expectedSizerId ||
    !Number.isInteger(measurement.totalUnits) ||
    measurement.totalUnits < 0 ||
    measurement.blockUnits.length !== blocks.length ||
    measurement.blockUnits.some(
      (item, index) =>
        item.blockId !== blocks[index]?.id ||
        !Number.isInteger(item.units) ||
        item.units < 0,
    )
  ) {
    throw new ContextInvariantError(
      "ContextSizer returned an invalid or misaligned measurement.",
    );
  }
}

function validateSummary(value: string): string {
  const normalized = value.trim();
  const bytes = new TextEncoder().encode(normalized).byteLength;
  if (normalized.length === 0 || bytes > MAX_COMPACTION_SUMMARY_BYTES) {
    throw new ContextInvariantError(
      "Compaction summary is empty or exceeds the size limit.",
      { bytes, maxBytes: MAX_COMPACTION_SUMMARY_BYTES },
    );
  }
  return normalized;
}

function validateRequestId(value: string): void {
  if (
    value.trim().length === 0 ||
    new TextEncoder().encode(value).byteLength > 1024
  ) {
    throw new ContextInvariantError(
      "Maintenance requestId is empty or too large.",
    );
  }
}

function assertBeginRequest(
  request: {
    readonly operationKind: string;
    readonly inputFingerprint: string;
    readonly requestId: string;
  },
  fingerprint: string,
): void {
  if (
    request.operationKind !== "context-maintenance-begin" ||
    request.inputFingerprint !== fingerprint
  ) {
    throw new StoreConflictError(
      "operation request",
      request.requestId,
      "requestId is already bound to a different maintenance operation",
    );
  }
}

function isCancellation(error: SerializedError): boolean {
  return (
    error.name === "AbortError" ||
    error.code === "ABORT_ERR" ||
    error.code === "CANCELLED"
  );
}

function maintenanceCancellation(
  reason: ContextMaintenanceCancellationReason,
): SerializedError {
  let message: string;
  switch (reason) {
    case "MAINTENANCE_BUDGET_EXHAUSTED_BEFORE_GENERATION":
      message =
        "Runtime exhausted its maintenance budget before summary generation.";
      break;
    case "MAINTENANCE_PASS_LIMIT_REACHED_BEFORE_GENERATION":
      message =
        "Runtime reached its compaction pass limit before summary generation.";
      break;
    case "RUNTIME_ABORTED_BEFORE_GENERATION":
      message = "Runtime was aborted before summary generation.";
      break;
    default:
      throw new ContextInvariantError(
        "Unsupported Context Maintenance cancellation reason.",
        { reason },
      );
  }
  return {
    name: "ContextMaintenanceCancelledError",
    message,
    code: reason,
  };
}

function requireEntity<T>(value: T | undefined, entity: string, id: string): T {
  if (value === undefined) throw new EntityNotFoundError(entity, id);
  return value;
}
