import {
  ActiveExplorationScopePreventsBranchTerminalError,
  ContextInvariantError,
  ContextCapacityExceededError,
  EntityNotFoundError,
  InvalidRunStateTransitionError,
  ProviderOutputValidationError,
  StoreConflictError,
  ToolProtocolError,
} from "../errors.js";
import {
  effectiveContextUnits,
  type ContextCapacityPolicy,
  validateContextCapacityPolicy,
} from "../capacity/context-capacity-policy.js";
import type {
  ContextMeasurement,
  ContextSizer,
} from "../capacity/context-sizer.js";
import type { NewContextBlock } from "../model/block.js";
import type {
  ContextRange,
  ContextRevision,
} from "../model/context-revision.js";
import type {
  ExecutionBranch,
  ModelCall,
  Run,
  RunExecutionState,
  SerializedError,
} from "../model/execution.js";
import type {
  Clock,
  ContextRevisionId,
  ExecutionBranchId,
  IdGenerator,
  ModelCallId,
  ObservationId,
  ReminderId,
  RunId,
  ToolCallId,
} from "../model/ids.js";
import type { SafePoint, Steer } from "../model/steer.js";
import type { ModelProvider } from "../provider/model-provider.js";
import { validateModelOutput } from "../provider/model-output-validator.js";
import type {
  ModelOutput,
  PreparedModelCall,
  ProviderToolDefinition,
} from "../provider/provider-message.js";
import type { GenericContextRenderer } from "../provider/generic-context-renderer.js";
import type { ContextEditor } from "../revision/context-editor.js";
import type { ContextStore, ContextStoreView } from "../store/context-store.js";
import {
  findToolCallInRun,
  type ObservationService,
} from "../tool/observation-service.js";
import {
  type ToolBindingEffect,
  unspecifiedCommitToolBindingEffect,
} from "../model/tool-binding.js";
import type { ToolObservation } from "../model/tool-observation.js";
import { canonicalJson } from "../tool/request-fingerprint.js";
import {
  PromiseTailBranchOperationCoordinator,
  type BranchOperationCoordinator,
} from "./branch-operation-coordinator.js";
import {
  ReminderScheduler,
  type ReminderRuntimeEvent,
} from "./reminder-scheduler.js";
import { transition } from "./run-state-machine.js";
import { SteerQueue } from "./steer-queue.js";
import type { PrefixSquashService } from "../squash/prefix-squash-service.js";

/** Optional preparation behavior enabled only by configured Runtime control. */
export interface PrepareModelCallOptions {
  readonly createExplorationCheckpoint?: boolean;
  readonly capacityPolicy?: ContextCapacityPolicy;
}

/** Result of atomically committing a complete provider output. */
export interface CommitModelOutputResult {
  readonly branch: ExecutionBranch;
  readonly outputContextRevision: ContextRevision;
  readonly safePoint: SafePoint;
}

/** Summary of explicit restart recovery work. */
export interface RecoveryReport {
  readonly recoveredModelCallIds: readonly ModelCallId[];
  readonly recoveredBranchIds: readonly ExecutionBranchId[];
}

/** Distinguishes Compaction itself from its final intervention-adjusted cursor. */
export interface CompactBranchResult {
  readonly compactionRevision: ContextRevision;
  readonly branch: ExecutionBranch;
  readonly currentRevision: ContextRevision;
  readonly deliveredReminderIds: readonly ReminderId[];
}

/** Runtime owner of all Execution Branch state transitions and safe-point intervention. */
export class RunExecutor {
  public constructor(
    private readonly store: ContextStore,
    private readonly editor: ContextEditor,
    private readonly renderer: GenericContextRenderer,
    private readonly observations: ObservationService,
    private readonly provider: ModelProvider,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    private readonly coordinator: BranchOperationCoordinator = new PromiseTailBranchOperationCoordinator(),
    private readonly prefixSquashes?: PrefixSquashService,
    private readonly contextSizer?: ContextSizer,
    private readonly reminders = new ReminderScheduler(),
    private readonly steerQueue = new SteerQueue(),
  ) {}

  /** Prepares and records a call without invoking the provider or committing output. */
  public async prepareModelCall(
    branchId: ExecutionBranchId,
    options: PrepareModelCallOptions = {},
  ): Promise<PreparedModelCall> {
    return this.coordinator.runExclusive(branchId, () =>
      this.prepareModelCallUnlocked(branchId, options),
    );
  }

  private async prepareModelCallUnlocked(
    branchId: ExecutionBranchId,
    options: PrepareModelCallOptions,
  ): Promise<PreparedModelCall> {
    let branch = await this.requireBranch(branchId);
    await this.assertBranchRunActive(branch, "model preparation");
    transition(branch.state, { kind: "prepare-model-call" });
    const beforePoint = await this.createSafePoint(
      branch.id,
      "before-model-call",
    );
    branch = await this.applyQueuedSteers(branch.id, beforePoint);
    branch = await this.deliverDueReminders(branch.id, {
      kind: "before-model-call",
    });

    const input = await this.renderer.materialize(branch.contextRevisionId);
    let contextMeasurement: ContextMeasurement | undefined;
    if (options.capacityPolicy !== undefined) {
      const policy = validateContextCapacityPolicy(options.capacityPolicy);
      if (this.contextSizer === undefined) {
        throw new ContextInvariantError("ContextSizer is not configured.");
      }
      const blocks = await this.store.read(async (view) => {
        const revision = requireEntity(
          view.getRevision(branch.contextRevisionId),
          "revision",
          branch.contextRevisionId,
        );
        return revision.blockIds.map((id) =>
          requireEntity(view.getBlock(id), "block", id),
        );
      });
      contextMeasurement = await this.contextSizer.measure({
        revisionId: branch.contextRevisionId,
        messages: input,
        blocks,
      });
      if (
        effectiveContextUnits(contextMeasurement.totalUnits, policy) >
        policy.maxInputUnits
      ) {
        // The hard gate runs before ModelCall insertion/provider invocation. Safe
        // Steer/Reminder revisions already committed above remain retryable facts.
        throw new ContextCapacityExceededError({
          revisionId: branch.contextRevisionId,
          measuredUnits: contextMeasurement.totalUnits,
          maxInputUnits: policy.maxInputUnits,
          reservedOutputUnits: policy.reservedOutputUnits,
          reservedInterventionUnits: policy.reservedInterventionUnits,
          sizerId: contextMeasurement.sizerId,
        });
      }
    }
    const continuation = await this.findContinuation(branch);
    const modelCallId = this.ids.next("modelcall");
    const startedAt = this.clock.now();
    const result = await this.store.transaction(async (tx) => {
      const current = requireEntity(
        tx.getBranch(branch.id),
        "branch",
        branch.id,
      );
      this.assertExpectedBranch(current, branch, "model preparation");
      const deliveredReminderIds = this.remindersVisibleIn(
        tx,
        current.contextRevisionId,
      );
      if (options.createExplorationCheckpoint === true) {
        if (this.prefixSquashes === undefined) {
          throw new ContextInvariantError(
            "Exploration checkpoint support is not configured.",
          );
        }
        this.prefixSquashes.ensureModelInputCandidateInTransaction(tx, current);
      }
      const call: ModelCall = {
        id: modelCallId,
        runId: current.runId,
        branchId: current.id,
        inputContextRevisionId: current.contextRevisionId,
        outputBlockIds: [],
        status: "started",
        provider: this.provider.name,
        providerContinuation: continuation,
        deliveredReminderIds,
        outputSignature: null,
        failure: null,
        cancellationReason: null,
        outputContextRevisionId: null,
        completionSafePointId: null,
        startedAt,
        completedAt: null,
      };
      tx.insertModelCall(call);
      for (const delivery of tx.listReminderDeliveriesByRun(current.runId)) {
        if (
          delivery.branchId === current.id &&
          delivery.modelCallId === null &&
          deliveredReminderIds.includes(delivery.reminderId)
        ) {
          tx.updateReminderDelivery({ ...delivery, modelCallId: call.id });
        }
      }
      tx.updateBranch({
        ...current,
        state: transition(current.state, {
          kind: "model-started",
          modelCallId: call.id,
        }),
      });
      return { call, deliveredReminderIds };
    });
    return {
      modelCall: result.call,
      input,
      deliveredReminderIds: result.deliveredReminderIds,
      providerContinuation: continuation,
      ...(contextMeasurement === undefined ? {} : { contextMeasurement }),
    };
  }

  /** Convenience path that invokes the injected provider after preparation. */
  public async completeNextModelCall(
    branchId: ExecutionBranchId,
    signal?: AbortSignal,
  ): Promise<CommitModelOutputResult> {
    const prepared = await this.prepareModelCall(branchId);
    return this.completePreparedModelCall(prepared.modelCall.id, signal);
  }

  /**
   * Invokes the Provider for a Model Call just persisted by prepareModelCall.
   * This split lets an outer process observer learn the durable ModelCall ID
   * before network waiting starts without taking ownership of failure recovery.
   */
  public async completePreparedModelCall(
    modelCallId: ModelCallId,
    signal?: AbortSignal,
    tools?: readonly ProviderToolDefinition[],
  ): Promise<CommitModelOutputResult> {
    const prepared = await this.store.read(async (view) => {
      const call = requireEntity(
        view.getModelCall(modelCallId),
        "model call",
        modelCallId,
      );
      const branch = requireEntity(
        view.getBranch(call.branchId),
        "branch",
        call.branchId,
      );
      this.assertRunActive(view, branch, "prepared Model Call execution");
      this.assertActiveModelCall(call, branch);
      return { call };
    });
    const input = await this.renderer.materialize(
      prepared.call.inputContextRevisionId,
    );
    let rawOutput: unknown;
    try {
      rawOutput = await this.provider.complete({
        messages: input,
        ...(tools === undefined ? {} : { tools }),
        continuation: prepared.call.providerContinuation,
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      if (signal?.aborted === true) {
        await this.cancelModelCall({
          modelCallId: prepared.call.id,
          reason: serializedError(error).message,
        });
      } else {
        await this.failModelCall({
          modelCallId: prepared.call.id,
          error: serializedError(error),
        });
      }
      throw error;
    }
    let output: ModelOutput;
    try {
      output = validateModelOutput(rawOutput);
    } catch (error) {
      if (!(error instanceof ProviderOutputValidationError)) throw error;
      await this.failModelCall({
        modelCallId: prepared.call.id,
        error: serializedError(error),
      });
      throw error;
    }
    return this.commitModelOutput({
      modelCallId: prepared.call.id,
      output,
    });
  }

  /** Fails a still-active Model Call and restores its unchanged Branch cursor. */
  public async failModelCall(input: {
    readonly modelCallId: ModelCallId;
    readonly error: SerializedError;
  }): Promise<ExecutionBranch> {
    const call = await this.requireModelCall(input.modelCallId);
    return this.coordinator.runExclusive(call.branchId, () =>
      this.failModelCallUnlocked(input),
    );
  }

  private async failModelCallUnlocked(input: {
    readonly modelCallId: ModelCallId;
    readonly error: SerializedError;
  }): Promise<ExecutionBranch> {
    const existing = await this.requireModelCall(input.modelCallId);
    this.assertBranchActive(
      await this.requireBranch(existing.branchId),
      "Model Call failure",
    );
    if (existing.status === "failed") {
      if (canonicalJson(existing.failure) !== canonicalJson(input.error)) {
        throw new StoreConflictError(
          "model call",
          existing.id,
          "a different failure is already recorded",
        );
      }
      return this.requireBranch(existing.branchId);
    }
    if (existing.status !== "started") {
      throw new StoreConflictError(
        "model call",
        existing.id,
        `status is ${existing.status}`,
      );
    }
    return this.store.transaction(async (tx) => {
      const call = requireEntity(
        tx.getModelCall(existing.id),
        "model call",
        existing.id,
      );
      const branch = requireEntity(
        tx.getBranch(existing.branchId),
        "branch",
        existing.branchId,
      );
      this.assertActiveModelCall(call, branch);
      tx.updateModelCall({
        ...call,
        status: "failed",
        failure: structuredClone(input.error),
        completedAt: this.clock.now(),
      });
      const recovered = {
        ...branch,
        state: { kind: "ready-for-model" as const },
      };
      tx.updateBranch(recovered);
      return recovered;
    });
  }

  /** Cancels a still-active Model Call and restores its unchanged Branch cursor. */
  public async cancelModelCall(input: {
    readonly modelCallId: ModelCallId;
    readonly reason: string;
  }): Promise<ExecutionBranch> {
    const call = await this.requireModelCall(input.modelCallId);
    return this.coordinator.runExclusive(call.branchId, () =>
      this.cancelModelCallUnlocked(input),
    );
  }

  private async cancelModelCallUnlocked(input: {
    readonly modelCallId: ModelCallId;
    readonly reason: string;
  }): Promise<ExecutionBranch> {
    const existing = await this.requireModelCall(input.modelCallId);
    this.assertBranchActive(
      await this.requireBranch(existing.branchId),
      "Model Call cancellation",
    );
    if (existing.status === "cancelled") {
      if (existing.cancellationReason !== input.reason) {
        throw new StoreConflictError(
          "model call",
          existing.id,
          "a different cancellation reason is already recorded",
        );
      }
      return this.requireBranch(existing.branchId);
    }
    if (existing.status !== "started") {
      throw new StoreConflictError(
        "model call",
        existing.id,
        `status is ${existing.status}`,
      );
    }
    return this.store.transaction(async (tx) => {
      const call = requireEntity(
        tx.getModelCall(existing.id),
        "model call",
        existing.id,
      );
      const branch = requireEntity(
        tx.getBranch(existing.branchId),
        "branch",
        existing.branchId,
      );
      this.assertActiveModelCall(call, branch);
      tx.updateModelCall({
        ...call,
        status: "cancelled",
        cancellationReason: input.reason,
        completedAt: this.clock.now(),
      });
      const recovered = {
        ...branch,
        state: { kind: "ready-for-model" as const },
      };
      tx.updateBranch(recovered);
      return recovered;
    });
  }

  /** Explicitly repairs Model Calls left active by a previous process exit. */
  public async recoverInterruptedExecutions(): Promise<RecoveryReport> {
    const calls = await this.store.read(async (view) =>
      view
        .listConversations()
        .flatMap((conversation) =>
          view.listTurnsByConversation(conversation.id),
        )
        .flatMap((turn) => view.listRunsByTurn(turn.id))
        .flatMap((run) => view.listModelCallsByRun(run.id))
        .filter((call) => call.status === "started"),
    );
    const recoveredModelCallIds: ModelCallId[] = [];
    const recoveredBranchIds: ExecutionBranchId[] = [];
    for (const call of calls) {
      const recovered = await this.coordinator.runExclusive(call.branchId, () =>
        this.recoverInterruptedModelCall(call.id),
      );
      if (recovered !== null) {
        recoveredModelCallIds.push(call.id);
        recoveredBranchIds.push(recovered.id);
      }
    }
    return { recoveredModelCallIds, recoveredBranchIds };
  }

  private async recoverInterruptedModelCall(
    modelCallId: ModelCallId,
  ): Promise<ExecutionBranch | null> {
    return this.store.transaction(async (tx) => {
      const call = tx.getModelCall(modelCallId);
      if (call?.status !== "started") return null;
      const branch = tx.getBranch(call.branchId);
      if (
        branch?.state.kind !== "model-streaming" ||
        branch.state.modelCallId !== call.id ||
        branch.contextRevisionId !== call.inputContextRevisionId
      ) {
        return null;
      }
      tx.updateModelCall({
        ...call,
        status: "failed",
        failure: {
          name: "InterruptedExecutionError",
          message: "Model call was interrupted by a process restart.",
          code: "INTERRUPTED_BY_RESTART",
        },
        completedAt: this.clock.now(),
      });
      const recovered = {
        ...branch,
        state: { kind: "ready-for-model" as const },
      };
      tx.updateBranch(recovered);
      return recovered;
    });
  }

  /** Commits only a complete output; repeated identical commits are idempotent. */
  public async commitModelOutput(input: {
    readonly modelCallId: ModelCallId;
    readonly output: ModelOutput;
  }): Promise<CommitModelOutputResult> {
    const output = validateModelOutput(input.output);
    const call = await this.requireModelCall(input.modelCallId);
    return this.coordinator.runExclusive(call.branchId, () =>
      this.commitModelOutputUnlocked({
        modelCallId: input.modelCallId,
        output,
      }),
    );
  }

  private async commitModelOutputUnlocked(input: {
    readonly modelCallId: ModelCallId;
    readonly output: ModelOutput;
  }): Promise<CommitModelOutputResult> {
    const signature = canonicalJson(input.output);
    const existing = await this.requireModelCall(input.modelCallId);
    if (existing.status === "completed") {
      this.assertBranchActive(
        await this.requireBranch(existing.branchId),
        "Model output commit",
      );
      if (existing.outputSignature !== signature) {
        throw new StoreConflictError(
          "model call",
          existing.id,
          "a different output is already committed",
        );
      }
      return this.reconstructCommit(existing);
    }
    if (existing.status !== "started") {
      throw new StoreConflictError(
        "model call",
        existing.id,
        `status is ${existing.status}`,
      );
    }
    const branch = await this.requireBranch(existing.branchId);
    await this.assertBranchRunActive(branch, "Model output commit");
    if (
      branch.state.kind !== "model-streaming" ||
      branch.state.modelCallId !== existing.id
    ) {
      throw new StoreConflictError(
        "model call",
        existing.id,
        "Branch no longer references this streaming attempt",
      );
    }

    const toolCalls = (input.output.toolCalls ?? []).map((call) => ({
      ...call,
      id: call.id ?? this.ids.next("toolcall"),
    }));
    const newBlocks: NewContextBlock[] = [];
    if (input.output.content !== undefined) {
      newBlocks.push({
        kind: "assistant-message",
        content: input.output.content,
        origin: { kind: "model-call", modelCallId: existing.id },
      });
    }
    for (const call of toolCalls) {
      newBlocks.push({
        kind: "tool-call",
        callId: call.id,
        toolName: call.name,
        arguments: structuredClone(call.arguments),
        toolRevision: call.toolRevision,
        ...(call.environmentIdentity === undefined
          ? {}
          : { environmentIdentity: call.environmentIdentity }),
        origin: { kind: "model-call", modelCallId: existing.id },
      });
    }
    const outputRevision = await this.editor.append({
      baseRevisionId: existing.inputContextRevisionId,
      blocks: newBlocks,
    });
    const outputBlockIds =
      outputRevision.operation.kind === "append"
        ? outputRevision.operation.insertedBlockIds
        : [];
    let cursorRevision = outputRevision;

    const expiringIds = await this.expiringReminderBlockIds(existing);
    if (expiringIds.length > 0) {
      // One-call reminders need a distinct expiry Revision so the exact consumed input stays auditable.
      cursorRevision = await this.editor.removeBlocks({
        baseRevisionId: cursorRevision.id,
        blockIds: expiringIds,
        reason: "expire-injection",
      });
    }

    const completedAt = this.clock.now();
    const completionSafePoint: SafePoint = {
      id: this.ids.next("safepoint"),
      runId: branch.runId,
      branchId: branch.id,
      contextRevisionId: cursorRevision.id,
      kind: "after-model-output",
      createdAt: this.clock.now(),
    };
    const updatedBranch = await this.store.transaction(async (tx) => {
      const currentCall = requireEntity(
        tx.getModelCall(existing.id),
        "model call",
        existing.id,
      );
      const currentBranch = requireEntity(
        tx.getBranch(branch.id),
        "branch",
        branch.id,
      );
      if (currentCall.status !== "started") {
        throw new StoreConflictError(
          "model call",
          existing.id,
          "status changed during output commit",
        );
      }
      if (
        currentBranch.contextRevisionId !== existing.inputContextRevisionId ||
        currentBranch.state.kind !== "model-streaming" ||
        currentBranch.state.modelCallId !== existing.id
      ) {
        throw new StoreConflictError(
          "branch",
          currentBranch.id,
          "Model Call no longer owns the streaming Branch state",
        );
      }
      tx.updateModelCall({
        ...currentCall,
        outputBlockIds,
        status: "completed",
        providerContinuation: input.output.continuation ?? null,
        outputSignature: signature,
        failure: null,
        outputContextRevisionId: outputRevision.id,
        completionSafePointId: completionSafePoint.id,
        completedAt,
      });
      const nextState = transition(currentBranch.state, {
        kind: "model-output-committed",
        modelCallId: existing.id,
        toolCallIds: toolCalls.map((call) => call.id),
      });
      const nextBranch = {
        ...currentBranch,
        contextRevisionId: cursorRevision.id,
        state: nextState,
      };
      tx.updateBranch(nextBranch);
      tx.insertSafePoint(completionSafePoint);
      for (const reminderId of currentCall.deliveredReminderIds) {
        const reminder = tx.getReminder(reminderId);
        if (reminder?.lifetime.kind === "one-model-call") {
          tx.updateReminder({ ...reminder, status: "expired" });
        }
      }
      for (const delivery of tx.listReminderDeliveriesByRun(
        currentBranch.runId,
      )) {
        if (delivery.modelCallId === currentCall.id && expiringIds.length > 0) {
          tx.updateReminderDelivery({
            ...delivery,
            expiredRevisionId: cursorRevision.id,
          });
        }
      }
      return nextBranch;
    });

    let finalBranch = updatedBranch;
    if (updatedBranch.state.kind === "tool-pending") {
      const queued = await this.queuedSteers(updatedBranch.id);
      if (queued.length > 0) {
        const closed = await this.cancelPendingTools(updatedBranch);
        finalBranch = await this.applyQueuedSteers(
          closed.branch.id,
          closed.safePoint,
        );
      }
    } else {
      finalBranch = await this.applyQueuedSteers(
        updatedBranch.id,
        completionSafePoint,
      );
    }
    return {
      branch: finalBranch,
      outputContextRevision: outputRevision,
      safePoint: completionSafePoint,
    };
  }

  /** Records a queued Steer without mutating Context in unsafe streaming/tool-running states. */
  public async queueSteer(input: {
    readonly runId: string;
    readonly branchId: ExecutionBranchId;
    readonly content: string;
  }): Promise<Steer> {
    return this.store.transaction(async (tx) => {
      const branch = requireEntity(
        tx.getBranch(input.branchId),
        "branch",
        input.branchId,
      );
      if (branch.runId !== input.runId) {
        throw new ContextInvariantError(
          "Steer branch does not belong to the supplied Run.",
          input,
        );
      }
      this.assertRunActive(tx, branch, "Steer queueing");
      transition(branch.state, { kind: "steer-queued", steerId: "pending" });
      const steer: Steer = {
        id: this.ids.next("steer"),
        runId: input.runId,
        targetBranchId: input.branchId,
        content: input.content,
        status: "queued",
        receivedAt: this.clock.now(),
        appliedAt: null,
        appliedAtSafePointId: null,
      };
      tx.insertSteer(steer);
      return steer;
    });
  }

  /** Marks one pending Tool Call running; remaining Calls are recomputed after its result. */
  public async startTool(
    branchId: ExecutionBranchId,
    callId: ToolCallId,
  ): Promise<ExecutionBranch> {
    return this.coordinator.runExclusive(branchId, () =>
      this.startToolUnlocked(branchId, callId),
    );
  }

  private async startToolUnlocked(
    branchId: ExecutionBranchId,
    callId: ToolCallId,
  ): Promise<ExecutionBranch> {
    const branch = await this.requireBranch(branchId);
    await this.assertBranchRunActive(branch, "Tool start");
    return this.advanceBranch({
      branchId,
      expectedContextRevisionId: branch.contextRevisionId,
      expectedState: branch.state,
      nextContextRevisionId: branch.contextRevisionId,
      nextState: transition(branch.state, { kind: "tool-started", callId }),
    });
  }

  /** Commits a Tool Result on the same branch, then applies interventions at the safe point. */
  public async commitToolObservation(input: {
    readonly branchId: ExecutionBranchId;
    readonly callId: ToolCallId;
    readonly observationId: ObservationId;
    /**
     * Trusted evidence for this Call→Observation attachment. Omitted commits
     * persist `unknown` and cannot authorize Exploration squash.
     */
    readonly bindingEffect?: ToolBindingEffect;
  }): Promise<ExecutionBranch> {
    return this.coordinator.runExclusive(input.branchId, () =>
      this.commitToolObservationUnlocked(input),
    );
  }

  private async commitToolObservationUnlocked(input: {
    readonly branchId: ExecutionBranchId;
    readonly callId: ToolCallId;
    readonly observationId: ObservationId;
    readonly bindingEffect?: ToolBindingEffect;
  }): Promise<ExecutionBranch> {
    const before = await this.store.read(async (view) => {
      const branch = requireEntity(
        view.getBranch(input.branchId),
        "branch",
        input.branchId,
      );
      this.assertRunActive(view, branch, "Tool Result commit");
      const call = this.observations.findCall(
        view,
        branch.contextRevisionId,
        input.callId,
      );
      this.observations.assertCompatible(view, call, input.observationId);
      transition(branch.state, {
        kind: "tool-result-committed",
        callId: input.callId,
      });
      return { branch, call };
    });
    const revision = await this.editor.bindToolObservation({
      baseRevisionId: before.branch.contextRevisionId,
      branchId: before.branch.id,
      callId: input.callId,
      observationId: input.observationId,
      bindingEffect:
        input.bindingEffect ?? unspecifiedCommitToolBindingEffect(),
    });
    const pending = await this.pendingCalls(revision.id);
    let branch = await this.store.transaction(async (tx) => {
      const current = requireEntity(
        tx.getBranch(before.branch.id),
        "branch",
        before.branch.id,
      );
      this.assertExpectedBranch(current, before.branch, "Tool Result commit");
      const committedState = transition(current.state, {
        kind: "tool-result-committed",
        callId: input.callId,
      });
      const next = {
        ...current,
        contextRevisionId: revision.id,
        state:
          pending.length === 0
            ? committedState
            : { kind: "tool-pending" as const, callIds: pending },
      };
      tx.updateBranch(next);
      return next;
    });
    branch = await this.deliverDueReminders(branch.id, {
      kind: "after-tool-result",
      toolName: before.call.toolName,
    });
    const point = await this.createSafePoint(branch.id, "after-tool-result");
    if (branch.state.kind === "tool-pending") {
      const queued = await this.queuedSteers(branch.id);
      if (queued.length > 0) {
        const closed = await this.cancelPendingTools(branch);
        branch = await this.applyQueuedSteers(
          closed.branch.id,
          closed.safePoint,
        );
      }
    } else {
      branch = await this.applyQueuedSteers(branch.id, point);
    }
    return branch;
  }

  /** Forks a child branch for an alternative compatible Observation; source remains unchanged. */
  public async branchWithToolObservation(input: {
    readonly sourceBranchId: ExecutionBranchId;
    readonly callId: ToolCallId;
    readonly observationId: ObservationId;
  }): Promise<ExecutionBranch> {
    return this.coordinator.runExclusive(input.sourceBranchId, () =>
      this.branchWithToolObservationUnlocked(input),
    );
  }

  private async branchWithToolObservationUnlocked(input: {
    readonly sourceBranchId: ExecutionBranchId;
    readonly callId: ToolCallId;
    readonly observationId: ObservationId;
  }): Promise<ExecutionBranch> {
    const sourceData = await this.store.read(async (view) => {
      const source = requireEntity(
        view.getBranch(input.sourceBranchId),
        "branch",
        input.sourceBranchId,
      );
      this.assertRunActive(view, source, "alternative Branch creation");
      const call = this.observations.findCall(
        view,
        source.contextRevisionId,
        input.callId,
      );
      this.observations.assertCompatible(view, call, input.observationId);
      if (this.hasResult(view, source.contextRevisionId, input.callId)) {
        throw new ToolProtocolError(
          "Source Context already binds this Tool Call.",
          {
            callId: input.callId,
          },
        );
      }
      const observation = requireEntity(
        view.getObservation(input.observationId),
        "observation",
        input.observationId,
      );
      const bindingEffect = replayedBindingEffect(view, observation);
      return { source, call, bindingEffect };
    });
    const childId = this.ids.next("branch");
    const child: ExecutionBranch = {
      id: childId,
      runId: sourceData.source.runId,
      contextRevisionId: sourceData.source.contextRevisionId,
      state: sourceData.source.state,
      disposition: { kind: "active" },
      parentBranchId: sourceData.source.id,
      forkReason: "alternative-tool-observation",
      createdAt: this.clock.now(),
    };
    await this.store.transaction(async (tx) => tx.insertBranch(child));
    const revision = await this.editor.bindToolObservation({
      baseRevisionId: child.contextRevisionId,
      branchId: child.id,
      callId: input.callId,
      observationId: input.observationId,
      bindingEffect: sourceData.bindingEffect,
    });
    const pending = await this.pendingCalls(revision.id);
    let updated: ExecutionBranch = await this.store.transaction(async (tx) => {
      const current = requireEntity(tx.getBranch(child.id), "branch", child.id);
      this.assertExpectedBranch(current, child, "alternative Branch binding");
      const state =
        pending.length === 0
          ? { kind: "tool-result-committed" as const, callId: input.callId }
          : { kind: "tool-pending" as const, callIds: pending };
      const next = { ...current, contextRevisionId: revision.id, state };
      tx.updateBranch(next);
      return next;
    });
    updated = await this.deliverDueReminders(updated.id, {
      kind: "after-tool-result",
      toolName: sourceData.call.toolName,
    });
    await this.createSafePoint(updated.id, "after-tool-result");
    return updated;
  }

  /** Compacts a branch cursor while preserving the old Revision, Blocks, and Turn tree. */
  public async compactBranch(input: {
    readonly branchId: ExecutionBranchId;
    readonly range: ContextRange;
    readonly summary: {
      readonly content: string;
      readonly generatorModelCallId?: ModelCallId;
    };
  }): Promise<CompactBranchResult> {
    return this.coordinator.runExclusive(input.branchId, () =>
      this.compactBranchUnlocked(input),
    );
  }

  private async compactBranchUnlocked(input: {
    readonly branchId: ExecutionBranchId;
    readonly range: ContextRange;
    readonly summary: {
      readonly content: string;
      readonly generatorModelCallId?: ModelCallId;
    };
  }): Promise<CompactBranchResult> {
    const branch = await this.requireBranch(input.branchId);
    await this.assertBranchRunActive(branch, "Compaction");
    if (branch.state.kind === "tool-pending") {
      throw new ContextInvariantError(
        "Compaction cannot run while Tool Calls are pending.",
        { branchId: branch.id, callIds: branch.state.callIds },
      );
    }
    if (
      branch.state.kind === "model-streaming" ||
      branch.state.kind === "tool-running"
    ) {
      throw new InvalidRunStateTransitionError(branch.state.kind, "compaction");
    }
    const revision = await this.editor.compact({
      baseRevisionId: branch.contextRevisionId,
      range: input.range,
      summary: input.summary,
    });
    await this.advanceBranch({
      branchId: branch.id,
      expectedContextRevisionId: branch.contextRevisionId,
      expectedState: branch.state,
      nextContextRevisionId: revision.id,
      nextState: branch.state,
    });
    const deliveredReminderIds: ReminderId[] = [];
    const finalBranch = await this.deliverDueReminders(
      branch.id,
      { kind: "after-compaction" },
      deliveredReminderIds,
    );
    const currentRevision = await this.store.read(async (view) =>
      requireEntity(
        view.getRevision(finalBranch.contextRevisionId),
        "revision",
        finalBranch.contextRevisionId,
      ),
    );
    return {
      compactionRevision: revision,
      branch: finalBranch,
      currentRevision,
      deliveredReminderIds,
    };
  }

  /** Marks a closed Branch terminal without implicitly selecting it. */
  public async completeBranch(
    branchId: ExecutionBranchId,
  ): Promise<ExecutionBranch> {
    return this.coordinator.runExclusive(branchId, () =>
      this.completeBranchUnlocked(branchId),
    );
  }

  private async completeBranchUnlocked(
    branchId: ExecutionBranchId,
  ): Promise<ExecutionBranch> {
    const existing = await this.requireBranch(branchId);
    this.assertBranchActive(existing, "Branch completion");
    if (existing.state.kind === "completed") return existing;
    await this.assertBranchRunActive(existing, "Branch completion");
    if (existing.state.kind === "failed") {
      throw new StoreConflictError(
        "branch",
        existing.id,
        "a failed Branch cannot become completed",
      );
    }
    const nextState = transition(existing.state, { kind: "branch-completed" });
    return this.store.transaction(async (tx) => {
      const branch = requireEntity(
        tx.getBranch(existing.id),
        "branch",
        existing.id,
      );
      this.assertExpectedBranch(branch, existing, "Branch completion");
      const run = requireEntity(tx.getRun(branch.runId), "run", branch.runId);
      this.assertRunActive(tx, branch, "Branch completion");
      const activeScope = findActiveScopeOnBranch(tx, branch);
      if (activeScope !== undefined) {
        throw new ActiveExplorationScopePreventsBranchTerminalError({
          branchId: branch.id,
          scopeId: activeScope.id,
          transition: "completion",
        });
      }
      const completed = { ...branch, state: nextState };
      tx.updateBranch(completed);
      if (run.selectedBranchId === branch.id) {
        tx.updateRun({
          ...run,
          status: "completed",
          completedAt: this.clock.now(),
        });
      }
      return completed;
    });
  }

  /** Marks a closed Branch failed with a durable structured error. */
  public async failBranch(input: {
    readonly branchId: ExecutionBranchId;
    readonly error: SerializedError;
  }): Promise<ExecutionBranch> {
    return this.coordinator.runExclusive(input.branchId, () =>
      this.failBranchUnlocked(input),
    );
  }

  private async failBranchUnlocked(input: {
    readonly branchId: ExecutionBranchId;
    readonly error: SerializedError;
  }): Promise<ExecutionBranch> {
    const existing = await this.requireBranch(input.branchId);
    this.assertBranchActive(existing, "Branch failure");
    if (existing.state.kind === "failed") {
      if (canonicalJson(existing.state.error) === canonicalJson(input.error)) {
        return existing;
      }
      throw new StoreConflictError(
        "branch",
        existing.id,
        "a different failure is already recorded",
      );
    }
    if (existing.state.kind === "completed") {
      throw new StoreConflictError(
        "branch",
        existing.id,
        "a completed Branch cannot become failed",
      );
    }
    if (
      existing.state.kind === "model-streaming" ||
      existing.state.kind === "tool-running"
    ) {
      throw new InvalidRunStateTransitionError(
        existing.state.kind,
        "branch-failed",
      );
    }
    await this.assertBranchRunActive(existing, "Branch failure");
    const nextState = transition(existing.state, {
      kind: "branch-failed",
      error: input.error,
    });
    return this.store.transaction(async (tx) => {
      const branch = requireEntity(
        tx.getBranch(existing.id),
        "branch",
        existing.id,
      );
      this.assertExpectedBranch(branch, existing, "Branch failure");
      const run = requireEntity(tx.getRun(branch.runId), "run", branch.runId);
      this.assertRunActive(tx, branch, "Branch failure");
      const activeScope = findActiveScopeOnBranch(tx, branch);
      if (activeScope !== undefined) {
        throw new ActiveExplorationScopePreventsBranchTerminalError({
          branchId: branch.id,
          scopeId: activeScope.id,
          transition: "failure",
        });
      }
      const failed = { ...branch, state: nextState };
      tx.updateBranch(failed);
      if (run.selectedBranchId === branch.id) {
        tx.updateRun({
          ...run,
          status: "failed",
          completedAt: this.clock.now(),
        });
      }
      return failed;
    });
  }

  /** Cancels a Run atomically and cancels any active Model Call attempts. */
  public async cancelRun(input: {
    readonly runId: RunId;
    readonly reason: string;
  }): Promise<Run> {
    const data = await this.store.read(async (view) => ({
      run: requireEntity(view.getRun(input.runId), "run", input.runId),
      branchIds: view
        .listBranchesByRun(input.runId)
        .map((branch) => branch.id)
        .sort(),
    }));
    if (data.run.status === "cancelled") {
      if (data.run.cancellationReason !== input.reason) {
        throw new StoreConflictError(
          "run",
          data.run.id,
          "a different cancellation reason is already recorded",
        );
      }
      return data.run;
    }
    return this.runExclusiveBranches(data.branchIds, async () =>
      this.store.transaction(async (tx) => {
        const run = requireEntity(tx.getRun(input.runId), "run", input.runId);
        if (run.status === "cancelled") {
          if (run.cancellationReason !== input.reason) {
            throw new StoreConflictError(
              "run",
              run.id,
              "a different cancellation reason is already recorded",
            );
          }
          return run;
        }
        if (run.status === "completed" || run.status === "failed") {
          throw new StoreConflictError(
            "run",
            run.id,
            `status is ${run.status}`,
          );
        }
        for (const branch of tx.listBranchesByRun(run.id)) {
          if (branch.state.kind !== "model-streaming") continue;
          const call = requireEntity(
            tx.getModelCall(branch.state.modelCallId),
            "model call",
            branch.state.modelCallId,
          );
          this.assertActiveModelCall(call, branch);
          tx.updateModelCall({
            ...call,
            status: "cancelled",
            cancellationReason: input.reason,
            completedAt: this.clock.now(),
          });
          tx.updateBranch({
            ...branch,
            state: { kind: "ready-for-model" },
          });
        }
        const cancelled: Run = {
          ...run,
          status: "cancelled",
          cancellationReason: input.reason,
          completedAt: this.clock.now(),
        };
        tx.updateRun(cancelled);
        return cancelled;
      }),
    );
  }

  private async cancelPendingTools(branch: ExecutionBranch): Promise<{
    readonly branch: ExecutionBranch;
    readonly safePoint: SafePoint;
  }> {
    if (branch.state.kind !== "tool-pending") {
      throw new InvalidRunStateTransitionError(
        branch.state.kind,
        "cancel-pending-tools",
      );
    }
    let current = branch;
    for (const callId of branch.state.callIds) {
      const call = await this.store.read(async (view) =>
        this.observations.findCall(view, current.contextRevisionId, callId),
      );
      const observation = await this.observations.record({
        toolName: call.toolName,
        arguments: call.arguments,
        toolRevision: call.toolRevision,
        ...(call.environmentIdentity === undefined
          ? {}
          : { environmentIdentity: call.environmentIdentity }),
        content: {
          cancelled: true,
          reason: "queued steer before tool execution",
        },
        resultKind: "cancelled",
        provenance: {
          kind: "synthetic",
          reason: "steer cancelled an unstarted tool call",
        },
      });
      const revision = await this.editor.bindToolObservation({
        baseRevisionId: current.contextRevisionId,
        branchId: current.id,
        callId,
        observationId: observation.id,
        bindingEffect: {
          kind: "unknown",
          reason: "steer-cancelled-unstarted-tool-call",
        },
      });
      current = await this.store.transaction(async (tx) => {
        const stored = requireEntity(
          tx.getBranch(current.id),
          "branch",
          current.id,
        );
        this.assertExpectedBranch(stored, current, "pending Tool closure");
        const next = {
          ...stored,
          contextRevisionId: revision.id,
          state: transition(stored.state, {
            kind: "tool-result-committed",
            callId,
          }),
        };
        tx.updateBranch(next);
        return next;
      });
    }
    const safePoint = await this.createSafePoint(
      current.id,
      "after-tool-result",
    );
    return { branch: current, safePoint };
  }

  private async applyQueuedSteers(
    branchId: ExecutionBranchId,
    safePoint: SafePoint,
  ): Promise<ExecutionBranch> {
    let branch = await this.requireBranch(branchId);
    const steers = await this.queuedSteers(branchId);
    for (const steer of steers) {
      if (
        branch.state.kind === "model-streaming" ||
        branch.state.kind === "tool-running"
      ) {
        return branch;
      }
      branch = await this.store.transaction(async (tx) => {
        const current = requireEntity(
          tx.getBranch(branch.id),
          "branch",
          branch.id,
        );
        this.assertExpectedBranch(current, branch, "Steer application");
        this.assertRunActive(tx, current, "Steer application");
        if (
          current.state.kind === "model-streaming" ||
          current.state.kind === "tool-running"
        ) {
          throw new InvalidRunStateTransitionError(
            current.state.kind,
            "steer-applied",
          );
        }
        const queued = requireEntity(tx.getSteer(steer.id), "steer", steer.id);
        if (queued.status !== "queued") {
          throw new StoreConflictError(
            "steer",
            queued.id,
            `status is ${queued.status}`,
          );
        }
        // The Steer status, its immutable instruction Revision, and the cursor
        // must commit together; splitting them can permanently hide user input.
        const revision = this.editor.applySteerInTransaction(tx, {
          baseRevisionId: current.contextRevisionId,
          steerId: queued.id,
          safePointId: safePoint.id,
        });
        const next = {
          ...current,
          contextRevisionId: revision.id,
          state: transition(current.state, {
            kind: "steer-applied",
            steerId: steer.id,
          }),
        };
        tx.updateBranch(next);
        return next;
      });
    }
    return branch;
  }

  private async deliverDueReminders(
    branchId: ExecutionBranchId,
    event: ReminderRuntimeEvent,
    deliveredReminderIds?: ReminderId[],
  ): Promise<ExecutionBranch> {
    const expected = await this.requireBranch(branchId);
    const result = await this.store.transaction(async (tx) => {
      const current = requireEntity(tx.getBranch(branchId), "branch", branchId);
      this.assertExpectedBranch(current, expected, "Reminder delivery");
      this.assertRunActive(tx, current, "Reminder delivery");
      if (
        current.state.kind === "model-streaming" ||
        current.state.kind === "tool-running"
      ) {
        throw new InvalidRunStateTransitionError(
          current.state.kind,
          "reminder-delivery",
        );
      }
      // Recompute inside the write transaction: a Run-level Reminder is consumed
      // by exactly the first Branch whose matching trigger commits.
      const due = this.reminders.due(
        tx.listRemindersByRun(current.runId),
        event,
      );
      if (due.length === 0) {
        return { branch: current, reminderIds: [] as ReminderId[] };
      }
      // Delivery metadata and Branch visibility are one atomic fact. Adapter
      // persistence failure must leave every Reminder scheduled and retryable.
      const delivered = this.editor.deliverRemindersInTransaction(tx, {
        baseRevisionId: current.contextRevisionId,
        branchId: current.id,
        reminderIds: due.map((reminder) => reminder.id),
      });
      const next = {
        ...current,
        contextRevisionId: delivered.revision.id,
      };
      tx.updateBranch(next);
      return {
        branch: next,
        reminderIds: delivered.deliveries.map(
          (delivery) => delivery.reminderId,
        ),
      };
    });
    deliveredReminderIds?.push(...result.reminderIds);
    return result.branch;
  }

  private async createSafePoint(
    branchId: ExecutionBranchId,
    kind: SafePoint["kind"],
  ): Promise<SafePoint> {
    const branch = await this.requireBranch(branchId);
    if (
      branch.state.kind === "model-streaming" ||
      branch.state.kind === "tool-running"
    ) {
      throw new InvalidRunStateTransitionError(
        branch.state.kind,
        `safe-point:${kind}`,
      );
    }
    await this.renderer.materialize(branch.contextRevisionId, {
      allowPendingToolCalls: branch.state.kind === "tool-pending",
    });
    const point: SafePoint = {
      id: this.ids.next("safepoint"),
      runId: branch.runId,
      branchId: branch.id,
      contextRevisionId: branch.contextRevisionId,
      kind,
      createdAt: this.clock.now(),
    };
    return this.store.transaction(async (tx) => {
      const current = requireEntity(
        tx.getBranch(branch.id),
        "branch",
        branch.id,
      );
      this.assertExpectedBranch(current, branch, "Safe Point creation");
      this.assertRunActive(tx, current, "Safe Point creation");
      tx.insertSafePoint(point);
      return point;
    });
  }

  private remindersVisibleIn(
    view: ContextStoreView,
    revisionId: string,
  ): readonly string[] {
    const revision = requireEntity(
      view.getRevision(revisionId),
      "revision",
      revisionId,
    );
    return revision.blockIds.flatMap((id) => {
      const block = view.getBlock(id);
      return block?.kind === "reminder" ? [block.reminderId] : [];
    });
  }

  private async expiringReminderBlockIds(
    call: ModelCall,
  ): Promise<readonly string[]> {
    return this.store.read(async (view) => {
      const revision = requireEntity(
        view.getRevision(call.inputContextRevisionId),
        "revision",
        call.inputContextRevisionId,
      );
      const expiring = new Set(
        call.deliveredReminderIds.filter(
          (id) => view.getReminder(id)?.lifetime.kind === "one-model-call",
        ),
      );
      return revision.blockIds.filter((id) => {
        const block = view.getBlock(id);
        return block?.kind === "reminder" && expiring.has(block.reminderId);
      });
    });
  }

  private async queuedSteers(branchId: string): Promise<readonly Steer[]> {
    return this.store.read(async (view) =>
      this.steerQueue.pending(view.listSteersByBranch(branchId)),
    );
  }

  private async pendingCalls(
    revisionId: string,
  ): Promise<readonly ToolCallId[]> {
    return this.store.read(async (view) => {
      const revision = requireEntity(
        view.getRevision(revisionId),
        "revision",
        revisionId,
      );
      const calls = revision.blockIds.flatMap((id) => {
        const block = view.getBlock(id);
        return block?.kind === "tool-call" ? [block.callId] : [];
      });
      const results = new Set(
        revision.blockIds.flatMap((id) => {
          const block = view.getBlock(id);
          return block?.kind === "tool-result" ? [block.callId] : [];
        }),
      );
      return calls.filter((id) => !results.has(id));
    });
  }

  private hasResult(
    view: ContextStoreView,
    revisionId: string,
    callId: string,
  ): boolean {
    const revision = requireEntity(
      view.getRevision(revisionId),
      "revision",
      revisionId,
    );
    return revision.blockIds.some((id) => {
      const block = view.getBlock(id);
      return block?.kind === "tool-result" && block.callId === callId;
    });
  }

  private async findContinuation(
    branch: ExecutionBranch,
  ): Promise<ModelCall["providerContinuation"]> {
    return this.store.read(async (view) => {
      const call = view
        .listModelCallsByRun(branch.runId)
        .filter(
          (candidate) =>
            candidate.branchId === branch.id &&
            candidate.status === "completed" &&
            candidate.outputContextRevisionId === branch.contextRevisionId &&
            candidate.providerContinuation !== null,
        )
        .sort((left, right) => right.startedAt - left.startedAt)[0];
      return call?.providerContinuation ?? null;
    });
  }

  private async reconstructCommit(
    call: ModelCall,
  ): Promise<CommitModelOutputResult> {
    return this.store.read(async (view) => {
      const branch = requireEntity(
        view.getBranch(call.branchId),
        "branch",
        call.branchId,
      );
      const outputRevision =
        call.outputContextRevisionId === null
          ? undefined
          : view.getRevision(call.outputContextRevisionId);
      const safePoint =
        call.completionSafePointId === null
          ? undefined
          : view.getSafePoint(call.completionSafePointId);
      if (outputRevision === undefined || safePoint === undefined) {
        throw new ContextInvariantError(
          "Completed Model Call is missing its output Revision or Safe Point.",
          {
            modelCallId: call.id,
          },
        );
      }
      return { branch, outputContextRevision: outputRevision, safePoint };
    });
  }

  private async requireBranch(id: ExecutionBranchId): Promise<ExecutionBranch> {
    return this.store.read(async (view) =>
      requireEntity(view.getBranch(id), "branch", id),
    );
  }

  private async requireModelCall(id: ModelCallId): Promise<ModelCall> {
    return this.store.read(async (view) =>
      requireEntity(view.getModelCall(id), "model call", id),
    );
  }

  private async assertBranchRunActive(
    branch: ExecutionBranch,
    operation: string,
  ): Promise<void> {
    await this.store.read(async (view) => {
      this.assertRunActive(view, branch, operation);
    });
  }

  private assertRunActive(
    view: ContextStoreView,
    branch: ExecutionBranch,
    operation: string,
  ): void {
    this.assertBranchActive(branch, operation);
    const run = requireEntity(view.getRun(branch.runId), "run", branch.runId);
    if (run.status !== "running" && run.status !== "paused") {
      throw new StoreConflictError(
        "run",
        run.id,
        `${operation} is unavailable while status is ${run.status}`,
      );
    }
  }

  private assertBranchActive(branch: ExecutionBranch, operation: string): void {
    if (branch.disposition.kind === "superseded-by-squash") {
      throw new StoreConflictError(
        "branch",
        branch.id,
        `${operation} is unavailable because squash '${branch.disposition.squashId}' superseded it`,
      );
    }
  }

  private async runExclusiveBranches<T>(
    branchIds: readonly ExecutionBranchId[],
    operation: () => Promise<T>,
    index = 0,
  ): Promise<T> {
    const branchId = branchIds[index];
    if (branchId === undefined) return operation();
    return this.coordinator.runExclusive(branchId, () =>
      this.runExclusiveBranches(branchIds, operation, index + 1),
    );
  }

  private async advanceBranch(input: {
    readonly branchId: ExecutionBranchId;
    readonly expectedContextRevisionId: ContextRevisionId;
    readonly expectedState: RunExecutionState;
    readonly nextContextRevisionId: ContextRevisionId;
    readonly nextState: RunExecutionState;
  }): Promise<ExecutionBranch> {
    return this.store.transaction(async (tx) => {
      const current = requireEntity(
        tx.getBranch(input.branchId),
        "branch",
        input.branchId,
      );
      this.assertExpectedBranch(
        current,
        {
          ...current,
          contextRevisionId: input.expectedContextRevisionId,
          state: input.expectedState,
        },
        "Branch advancement",
      );
      const next = {
        ...current,
        contextRevisionId: input.nextContextRevisionId,
        state: input.nextState,
      };
      tx.updateBranch(next);
      return next;
    });
  }

  private assertExpectedBranch(
    current: ExecutionBranch,
    expected: ExecutionBranch,
    operation: string,
  ): void {
    if (
      current.contextRevisionId !== expected.contextRevisionId ||
      canonicalJson(current.state) !== canonicalJson(expected.state) ||
      canonicalJson(current.disposition) !== canonicalJson(expected.disposition)
    ) {
      throw new StoreConflictError(
        "branch",
        current.id,
        `${operation} expected a different Context cursor or state`,
      );
    }
  }

  private assertActiveModelCall(
    call: ModelCall,
    branch: ExecutionBranch,
  ): void {
    if (
      call.status !== "started" ||
      branch.state.kind !== "model-streaming" ||
      branch.state.modelCallId !== call.id ||
      branch.contextRevisionId !== call.inputContextRevisionId
    ) {
      throw new StoreConflictError(
        "model call",
        call.id,
        "Branch has advanced beyond this streaming attempt",
      );
    }
  }
}

function requireEntity<T>(value: T | undefined, entity: string, id: string): T {
  if (value === undefined) throw new EntityNotFoundError(entity, id);
  return value;
}

function findActiveScopeOnBranch(
  view: ContextStoreView,
  branch: ExecutionBranch,
) {
  return view
    .listExplorationScopesByRun(branch.runId)
    .find(
      (scope) =>
        scope.ownerBranchId === branch.id &&
        view.getExplorationClosureByScope(scope.id) === undefined,
    );
}

/**
 * Alternative-observation forks never enter a handler. Optional source IDs are
 * filled only when a prior executed binding or valid replayed provenance exists.
 */
function replayedBindingEffect(
  view: ContextStoreView,
  observation: ToolObservation,
): ToolBindingEffect {
  const source = findReplaySource(view, observation);
  if (source === undefined) {
    return { kind: "replayed", sourceObservationId: observation.id };
  }
  return {
    kind: "replayed",
    sourceObservationId: observation.id,
    sourceRunId: source.sourceRunId,
    sourceCallId: source.sourceCallId,
  };
}

function findReplaySource(
  view: ContextStoreView,
  observation: ToolObservation,
): { readonly sourceRunId: string; readonly sourceCallId: string } | undefined {
  const seen = new Set<string>();
  let best:
    | {
        readonly createdAt: number;
        readonly sourceRunId: string;
        readonly sourceCallId: string;
      }
    | undefined;
  for (const revision of view.listRevisions()) {
    for (const blockId of revision.blockIds) {
      if (seen.has(blockId)) continue;
      seen.add(blockId);
      const block = view.getBlock(blockId);
      if (
        block?.kind !== "tool-result" ||
        block.observationId !== observation.id ||
        block.origin.effect.kind !== "executed"
      ) {
        continue;
      }
      const branch = view.getBranch(block.origin.branchId);
      if (branch === undefined) continue;
      if (best === undefined || block.createdAt < best.createdAt) {
        best = {
          createdAt: block.createdAt,
          sourceRunId: branch.runId,
          sourceCallId: block.callId,
        };
      }
    }
  }
  if (best !== undefined) {
    return {
      sourceRunId: best.sourceRunId,
      sourceCallId: best.sourceCallId,
    };
  }
  if (observation.provenance.kind !== "replayed") return undefined;
  if (
    findToolCallInRun(
      view,
      observation.provenance.sourceRunId,
      observation.provenance.sourceCallId,
    ) === undefined
  ) {
    return undefined;
  }
  return {
    sourceRunId: observation.provenance.sourceRunId,
    sourceCallId: observation.provenance.sourceCallId,
  };
}

function serializedError(error: unknown): SerializedError {
  if (error instanceof Error) {
    const withCode = error as Error & { readonly code?: unknown };
    return {
      name: error.name,
      message: error.message,
      ...(typeof withCode.code === "string" ? { code: withCode.code } : {}),
    };
  }
  return { name: "Error", message: String(error) };
}
