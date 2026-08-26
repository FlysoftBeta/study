import {
  ContextInvariantError,
  EntityNotFoundError,
  ExplorationSquashEffectsUnverifiedError,
  ExplorationScopeAlreadyActiveError,
  InvalidRunStateTransitionError,
  StoreConflictError,
} from "../errors.js";
import type { ExecutionBranch } from "../model/execution.js";
import type {
  ExplorationActor,
  ExplorationClosure,
  ExplorationScope,
} from "../model/exploration.js";
import type {
  Clock,
  ExecutionBranchId,
  ExplorationClosureId,
  ExplorationScopeId,
  IdGenerator,
  PrefixCheckpointId,
} from "../model/ids.js";
import type { ContextOperationRequest } from "../model/operation-request.js";
import { MAX_EXPLORATION_SUMMARY_BYTES } from "../model/prefix-squash.js";
import { ContextValidator } from "../revision/context-validator.js";
import {
  collectIntroducedBlocksBetween,
  findToolCallOnRevisionLineage,
  isRevisionAncestor,
} from "../revision/revision-lineage.js";
import type { BranchOperationCoordinator } from "../runtime/branch-operation-coordinator.js";
import type { PrefixSquashService } from "../squash/prefix-squash-service.js";
import type {
  ContextStore,
  ContextStoreTx,
  ContextStoreView,
} from "../store/context-store.js";
import type { ToolCallBlock, ToolResultBlock } from "../model/block.js";
import type { ToolObservation } from "../model/tool-observation.js";
import { findToolCallInRun } from "../tool/observation-service.js";
import {
  canonicalJson,
  toolCallRequestFingerprint,
} from "../tool/request-fingerprint.js";

/** Maximum UTF-8 size accepted for a model-readable exploration goal. */
export const MAX_EXPLORATION_GOAL_BYTES = 4 * 1024;
/** Maximum UTF-8 size of durable caller request identifiers. */
export const MAX_CONTEXT_REQUEST_ID_BYTES = 1024;

/** Manual API input for creating an immutable Exploration opening. */
export interface OpenExplorationScopeInput {
  readonly branchId: ExecutionBranchId;
  readonly checkpointId: PrefixCheckpointId;
  readonly goal: string;
  readonly requestId: string;
}

/** Manual API input for resolving an active Exploration Scope. */
export interface CloseExplorationScopeInput {
  readonly scopeId: ExplorationScopeId;
  readonly sourceBranchId: ExecutionBranchId;
  readonly disposition: "keep" | "squash" | "abandon";
  readonly retainedSummary?: string;
  readonly externalEffectsAssertion?: "none-or-read-only";
  readonly requestId: string;
}

type OpenWithActorInput = OpenExplorationScopeInput & {
  readonly openedBy: ExplorationActor;
};

type CloseWithActorInput = CloseExplorationScopeInput & {
  readonly closedBy: ExplorationActor;
};

type NormalizedCloseInput =
  | {
      readonly scopeId: ExplorationScopeId;
      readonly sourceBranchId: ExecutionBranchId;
      readonly disposition: "keep" | "abandon";
      readonly requestId: string;
      readonly closedBy: ExplorationActor;
    }
  | {
      readonly scopeId: ExplorationScopeId;
      readonly sourceBranchId: ExecutionBranchId;
      readonly disposition: "squash";
      readonly retainedSummary: string;
      readonly externalEffectsAssertion: "none-or-read-only";
      readonly requestId: string;
      readonly closedBy: ExplorationActor;
    };

/**
 * Owns Scope lifecycle rules and composes Prefix Squash in one transaction.
 * Scope records only reference Context facts; it never owns a message array.
 */
export class ExplorationService {
  public constructor(
    private readonly store: ContextStore,
    private readonly prefixSquashes: PrefixSquashService,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    private readonly coordinator: BranchOperationCoordinator,
    private readonly validator = new ContextValidator(),
  ) {}

  /** Opens a manual Scope at an existing stable Prefix Checkpoint. */
  public async openExplorationScope(
    input: OpenExplorationScopeInput,
  ): Promise<ExplorationScope> {
    return this.openWithActor({ ...input, openedBy: { kind: "manual" } });
  }

  /** Resolves a manual Scope, optionally reusing the Prefix Squash primitive. */
  public async closeExplorationScope(
    input: CloseExplorationScopeInput,
  ): Promise<ExplorationClosure> {
    return this.closeWithActor({ ...input, closedBy: { kind: "manual" } });
  }

  /**
   * Keeps an active Scope before Runtime completes a final-output Branch.
   * Keeping is intentionally lossless and the actor makes the policy decision auditable.
   */
  public async keepForFinalOutput(input: {
    readonly scopeId: ExplorationScopeId;
    readonly sourceBranchId: ExecutionBranchId;
    readonly requestId: string;
  }): Promise<ExplorationClosure> {
    return this.closeWithActor({
      ...input,
      disposition: "keep",
      closedBy: {
        kind: "runtime-policy",
        reason: "final-output-with-active-scope",
      },
    });
  }

  /** Runtime entry point that keeps Tool protocol and Scope opening atomic. */
  public openInTransaction(
    tx: ContextStoreTx,
    input: OpenWithActorInput,
  ): ExplorationScope {
    const normalized = normalizeOpenInput(input);
    const fingerprint = openFingerprint(normalized);
    const prior = tx.getOperationRequest(normalized.requestId);
    if (prior !== undefined) {
      assertSameRequest(prior, "exploration-open", fingerprint);
      return requireEntity(
        tx.getExplorationScope(prior.resultEntityId),
        "exploration scope",
        prior.resultEntityId,
      );
    }

    const branch = requireEntity(
      tx.getBranch(normalized.branchId),
      "branch",
      normalized.branchId,
    );
    this.assertBranchActive(tx, branch, "Exploration Scope opening");
    if (
      branch.state.kind !== "ready-for-model" &&
      branch.state.kind !== "tool-result-committed"
    ) {
      throw new InvalidRunStateTransitionError(
        branch.state.kind,
        "exploration-open",
      );
    }
    const checkpoint = requireEntity(
      tx.getPrefixCheckpoint(normalized.checkpointId),
      "prefix checkpoint",
      normalized.checkpointId,
    );
    if (
      checkpoint.runId !== branch.runId ||
      checkpoint.branchId !== branch.id
    ) {
      throw new ContextInvariantError(
        "Exploration Scope checkpoint must belong to its exact owner Branch and Run.",
        {
          checkpointId: checkpoint.id,
          checkpointBranchId: checkpoint.branchId,
          branchId: branch.id,
        },
      );
    }
    if (
      !isRevisionAncestor(
        tx,
        checkpoint.contextRevisionId,
        branch.contextRevisionId,
      )
    ) {
      throw new ContextInvariantError(
        "Exploration Scope Prefix is outside the owner Branch Context lineage.",
        { checkpointId: checkpoint.id, branchId: branch.id },
      );
    }
    const revision = requireEntity(
      tx.getRevision(branch.contextRevisionId),
      "revision",
      branch.contextRevisionId,
    );
    this.validator.validateForModel(tx, revision);
    const active = findActiveExplorationScope(tx, branch.id);
    if (active !== null) {
      throw new ExplorationScopeAlreadyActiveError(branch.id, active.id);
    }

    const scope: ExplorationScope = {
      id: this.ids.next("exploration-scope") as ExplorationScopeId,
      runId: branch.runId,
      ownerBranchId: branch.id,
      checkpointId: checkpoint.id,
      goal: normalized.goal,
      openedBy: structuredClone(normalized.openedBy),
      openedAt: this.clock.now(),
    };
    tx.insertExplorationScope(scope);
    tx.insertOperationRequest({
      requestId: normalized.requestId,
      operationKind: "exploration-open",
      inputFingerprint: fingerprint,
      resultEntityId: scope.id,
      createdAt: this.clock.now(),
    });
    return scope;
  }

  /** Runtime entry point that resolves a Scope in the caller's transaction. */
  public closeInTransaction(
    tx: ContextStoreTx,
    input: CloseWithActorInput,
  ): ExplorationClosure {
    const normalized = normalizeCloseInput(input);
    const fingerprint = closeFingerprint(normalized);
    const prior = tx.getOperationRequest(normalized.requestId);
    if (prior !== undefined) {
      assertSameRequest(prior, "exploration-close", fingerprint);
      const priorClosure = tx
        .listExplorationClosuresByRun(
          requireEntity(
            tx.getExplorationScope(normalized.scopeId),
            "exploration scope",
            normalized.scopeId,
          ).runId,
        )
        .find((closure) => closure.id === prior.resultEntityId);
      return requireEntity(
        priorClosure,
        "exploration closure",
        prior.resultEntityId,
      );
    }

    const scope = requireEntity(
      tx.getExplorationScope(normalized.scopeId),
      "exploration scope",
      normalized.scopeId,
    );
    if (tx.getExplorationClosureByScope(scope.id) !== undefined) {
      throw new StoreConflictError(
        "exploration scope",
        scope.id,
        "a Closure is already committed by a different request",
      );
    }
    const source = requireEntity(
      tx.getBranch(normalized.sourceBranchId),
      "branch",
      normalized.sourceBranchId,
    );
    if (source.id !== scope.ownerBranchId || source.runId !== scope.runId) {
      throw new ContextInvariantError(
        "Exploration Closure source must be the Scope owner Branch in the same Run.",
        {
          scopeId: scope.id,
          ownerBranchId: scope.ownerBranchId,
          sourceBranchId: source.id,
        },
      );
    }
    this.assertBranchActive(tx, source, "Exploration Scope closing");
    if (
      source.state.kind === "model-streaming" ||
      source.state.kind === "tool-pending" ||
      source.state.kind === "tool-running" ||
      source.state.kind === "completed" ||
      source.state.kind === "failed"
    ) {
      throw new InvalidRunStateTransitionError(
        source.state.kind,
        "exploration-close",
      );
    }
    const checkpoint = requireEntity(
      tx.getPrefixCheckpoint(scope.checkpointId),
      "prefix checkpoint",
      scope.checkpointId,
    );
    if (
      checkpoint.runId !== source.runId ||
      checkpoint.branchId !== source.id ||
      !isRevisionAncestor(
        tx,
        checkpoint.contextRevisionId,
        source.contextRevisionId,
      )
    ) {
      throw new ContextInvariantError(
        "Exploration Closure source head does not descend from its exact Prefix.",
        { scopeId: scope.id, sourceBranchId: source.id },
      );
    }
    const sourceHead = requireEntity(
      tx.getRevision(source.contextRevisionId),
      "revision",
      source.contextRevisionId,
    );
    this.validator.validateForModel(tx, sourceHead);

    if (normalized.disposition === "squash") {
      this.assertSquashEffectsAreReadOnly(
        tx,
        checkpoint.contextRevisionId,
        sourceHead.id,
      );
    }

    let resultBranch = source;
    let resultRevisionId = sourceHead.id;
    let squashRecordId: ExplorationClosure["squashRecordId"] = null;
    if (normalized.disposition === "squash") {
      // Autonomous Scope squash always leaves non-empty residue, preventing the
      // model from returning to an identical Prefix and repeating exploration.
      const squashed = this.prefixSquashes.squashToPrefixInTransaction(tx, {
        requestId: internalSquashRequestId(scope.id, normalized.requestId),
        checkpointId: checkpoint.id,
        sourceBranchId: source.id,
        expectedSourceHeadRevisionId: sourceHead.id,
        mode: { kind: "summary", content: normalized.retainedSummary },
        externalEffectsAssertion: "none-or-read-only",
      });
      resultBranch = squashed.resultBranch;
      resultRevisionId = squashed.resultRevision.id;
      squashRecordId = squashed.record.id;
    }

    const closure: ExplorationClosure = {
      id: this.ids.next("exploration-closure") as ExplorationClosureId,
      scopeId: scope.id,
      sourceBranchId: source.id,
      sourceHeadRevisionId: sourceHead.id,
      disposition: normalized.disposition,
      retainedSummary:
        normalized.disposition === "squash" ? normalized.retainedSummary : null,
      squashRecordId,
      resultBranchId: resultBranch.id,
      resultRevisionId,
      closedBy: structuredClone(normalized.closedBy),
      closedAt: this.clock.now(),
    };
    tx.insertExplorationClosure(closure);
    tx.insertOperationRequest({
      requestId: normalized.requestId,
      operationKind: "exploration-close",
      inputFingerprint: fingerprint,
      resultEntityId: closure.id,
      createdAt: this.clock.now(),
    });
    return closure;
  }

  /** Reads one immutable Scope opening. */
  public async getExplorationScope(
    id: ExplorationScopeId,
  ): Promise<ExplorationScope> {
    return this.store.read(async (view) =>
      requireEntity(view.getExplorationScope(id), "exploration scope", id),
    );
  }

  /** Reads a Scope's immutable Closure, or null while it remains active. */
  public async getExplorationClosure(
    scopeId: ExplorationScopeId,
  ): Promise<ExplorationClosure | null> {
    return this.store.read(async (view) => {
      requireEntity(
        view.getExplorationScope(scopeId),
        "exploration scope",
        scopeId,
      );
      return view.getExplorationClosureByScope(scopeId) ?? null;
    });
  }

  /** Derives the sole active Scope for a Branch from openings and Closures. */
  public async getActiveExplorationScope(
    branchId: ExecutionBranchId,
  ): Promise<ExplorationScope | null> {
    return this.store.read(async (view) => {
      requireEntity(view.getBranch(branchId), "branch", branchId);
      return findActiveExplorationScope(view, branchId);
    });
  }

  /** Transaction-scoped active Scope derivation used by control routing. */
  public findActiveInView(
    view: ContextStoreView,
    branchId: ExecutionBranchId,
  ): ExplorationScope | null {
    return findActiveExplorationScope(view, branchId);
  }

  private async openWithActor(
    input: OpenWithActorInput,
  ): Promise<ExplorationScope> {
    normalizeOpenInput(input);
    return this.coordinator.runExclusive(input.branchId, () =>
      this.store.transaction(async (tx) => this.openInTransaction(tx, input)),
    );
  }

  private async closeWithActor(
    input: CloseWithActorInput,
  ): Promise<ExplorationClosure> {
    normalizeCloseInput(input);
    return this.coordinator.runExclusive(input.sourceBranchId, () =>
      this.store.transaction(async (tx) => this.closeInTransaction(tx, input)),
    );
  }

  private assertBranchActive(
    view: ContextStoreView,
    branch: ExecutionBranch,
    operation: string,
  ): void {
    const run = requireEntity(view.getRun(branch.runId), "run", branch.runId);
    if (run.status !== "running" && run.status !== "paused") {
      throw new StoreConflictError(
        "run",
        run.id,
        `${operation} is unavailable while status is ${run.status}`,
      );
    }
    if (branch.disposition.kind !== "active") {
      throw new StoreConflictError(
        "branch",
        branch.id,
        `${operation} is unavailable after Prefix Squash supersession`,
      );
    }
  }

  /**
   * Audits every Tool Result binding introduced after the checkpoint, including
   * those later hidden by Compaction. Historical summaries are not effect proof.
   */
  private assertSquashEffectsAreReadOnly(
    view: ContextStoreView,
    checkpointRevisionId: string,
    sourceHeadRevisionId: string,
  ): void {
    const introduced = collectIntroducedBlocksBetween(
      view,
      checkpointRevisionId,
      sourceHeadRevisionId,
    );
    for (const item of introduced) {
      if (item.block.kind !== "tool-result") continue;
      assertBindingIsSafeToSquash(view, item.revisionId, item.block);
    }
  }
}

function unverifiedToolEffect(
  call: {
    readonly callId: string;
    readonly toolName: string;
    readonly toolRevision: string;
  },
  reason: string,
  extras: Readonly<Record<string, unknown>> = {},
): ExplorationSquashEffectsUnverifiedError {
  return new ExplorationSquashEffectsUnverifiedError({
    reason,
    callId: call.callId,
    toolName: call.toolName,
    toolRevision: call.toolRevision,
    ...extras,
  });
}

function assertBindingIsSafeToSquash(
  view: ContextStoreView,
  revisionId: string,
  result: ToolResultBlock,
): void {
  const call = findToolCallOnRevisionLineage(view, revisionId, result.callId);
  if (call === undefined) {
    throw new ExplorationSquashEffectsUnverifiedError({
      reason: "tool-call-is-missing",
      callId: result.callId,
      resultBlockId: result.id,
      revisionId,
    });
  }
  const observation = view.getObservation(result.observationId);
  if (observation === undefined) {
    throw unverifiedToolEffect(call, "observation-is-missing", {
      observationId: result.observationId,
    });
  }
  if (
    result.callId !== call.callId ||
    result.observationId !== observation.id ||
    result.resultKind !== observation.resultKind
  ) {
    throw unverifiedToolEffect(call, "binding-identities-are-inconsistent", {
      resultBlockId: result.id,
    });
  }
  if (
    observation.provenance.kind !== "synthetic" &&
    observation.provenance.kind !== "context-control" &&
    toolCallRequestFingerprint(call) !== observation.requestFingerprint
  ) {
    throw unverifiedToolEffect(call, "observation-fingerprint-mismatch");
  }
  const effect = result.origin.effect;
  switch (effect.kind) {
    case "executed":
      if (effect.classification !== "read-only") {
        throw unverifiedToolEffect(
          call,
          effect.classification === "idempotent"
            ? "execution-was-not-proven-read-only"
            : "binding-effect-is-inconsistent",
          { classification: effect.classification },
        );
      }
      if (
        observation.provenance.kind !== "executed" ||
        observation.provenance.toolName !== call.toolName ||
        observation.provenance.toolRevision !== call.toolRevision ||
        observation.provenance.executionId !== effect.executionId ||
        (observation.provenance.effectClassification !== undefined &&
          observation.provenance.effectClassification !== effect.classification)
      ) {
        throw unverifiedToolEffect(call, "executed-binding-is-inconsistent");
      }
      return;
    case "replayed":
      assertReplayedBindingIsSafe(view, call, observation, result, effect);
      return;
    case "policy-blocked":
      if (effect.policyCode !== "EXPLORATION_TOOL_NOT_READ_ONLY") {
        throw unverifiedToolEffect(call, "policy-block-code-is-invalid");
      }
      if (
        observation.provenance.kind !== "policy-blocked" ||
        observation.provenance.toolName !== call.toolName ||
        observation.provenance.toolRevision !== call.toolRevision ||
        observation.provenance.policyCode !== effect.policyCode
      ) {
        throw unverifiedToolEffect(call, "policy-block-provenance-mismatch");
      }
      return;
    case "context-control":
      if (
        observation.provenance.kind !== "context-control" ||
        observation.provenance.toolName !== call.toolName ||
        observation.provenance.toolRevision !== call.toolRevision ||
        observation.provenance.environmentIdentity !== "context-engine"
      ) {
        throw unverifiedToolEffect(call, "context-control-identity-mismatch");
      }
      return;
    case "unknown":
      throw unverifiedToolEffect(call, "binding-effect-is-unknown", {
        unknownReason: effect.reason,
      });
    default:
      throw unverifiedToolEffect(call, "binding-effect-is-missing");
  }
}

function assertReplayedBindingIsSafe(
  view: ContextStoreView,
  call: ToolCallBlock,
  observation: ToolObservation,
  result: ToolResultBlock,
  effect: Extract<ToolResultBlock["origin"]["effect"], { kind: "replayed" }>,
): void {
  if (effect.sourceObservationId !== result.observationId) {
    throw unverifiedToolEffect(call, "replayed-source-observation-mismatch", {
      sourceObservationId: effect.sourceObservationId,
      observationId: result.observationId,
    });
  }
  if (effect.sourceRunId === undefined && effect.sourceCallId === undefined) {
    return;
  }
  if (effect.sourceRunId === undefined || effect.sourceCallId === undefined) {
    throw unverifiedToolEffect(call, "replayed-source-ids-are-incomplete");
  }
  const sourceCall = findToolCallInRun(
    view,
    effect.sourceRunId,
    effect.sourceCallId,
  );
  if (sourceCall === undefined) {
    throw unverifiedToolEffect(
      call,
      "replayed-source-call-does-not-belong-to-source-run",
      {
        sourceRunId: effect.sourceRunId,
        sourceCallId: effect.sourceCallId,
      },
    );
  }
  if (
    observation.provenance.kind !== "synthetic" &&
    observation.provenance.kind !== "context-control" &&
    toolCallRequestFingerprint(sourceCall) !== observation.requestFingerprint
  ) {
    throw unverifiedToolEffect(
      call,
      "replayed-source-call-fingerprint-mismatch",
    );
  }
}

/** Derives the sole active Scope for a Branch from openings and Closures. */
export function findActiveExplorationScope(
  view: ContextStoreView,
  branchId: ExecutionBranchId,
): ExplorationScope | null {
  const branch = requireEntity(view.getBranch(branchId), "branch", branchId);
  const active = view
    .listExplorationScopesByRun(branch.runId)
    .filter(
      (scope) =>
        scope.ownerBranchId === branchId &&
        view.getExplorationClosureByScope(scope.id) === undefined,
    );
  if (active.length > 1) {
    throw new ContextInvariantError(
      "Branch has more than one active Exploration Scope.",
      { branchId, scopeIds: active.map((scope) => scope.id) },
    );
  }
  return active[0] ?? null;
}

function normalizeOpenInput(input: OpenWithActorInput): OpenWithActorInput {
  const requestId = validRequestId(input.requestId);
  const goal = input.goal.trim();
  const bytes = utf8Bytes(goal);
  if (goal.length === 0 || bytes > MAX_EXPLORATION_GOAL_BYTES) {
    throw new ContextInvariantError("Exploration goal is empty or too large.", {
      bytes,
      maxBytes: MAX_EXPLORATION_GOAL_BYTES,
    });
  }
  return { ...input, requestId, goal };
}

function normalizeCloseInput(input: CloseWithActorInput): NormalizedCloseInput {
  const requestId = validRequestId(input.requestId);
  if (input.disposition !== "squash") {
    if (
      input.retainedSummary !== undefined ||
      input.externalEffectsAssertion !== undefined
    ) {
      throw new ContextInvariantError(
        "keep/abandon Exploration Closure cannot carry squash-only fields.",
      );
    }
    return {
      scopeId: input.scopeId,
      sourceBranchId: input.sourceBranchId,
      disposition: input.disposition,
      requestId,
      closedBy: input.closedBy,
    };
  }
  if (input.externalEffectsAssertion !== "none-or-read-only") {
    throw new ContextInvariantError(
      "Exploration squash requires the none-or-read-only external-effects assertion.",
    );
  }
  const retainedSummary = input.retainedSummary?.trim() ?? "";
  const bytes = utf8Bytes(retainedSummary);
  if (retainedSummary.length === 0 || bytes > MAX_EXPLORATION_SUMMARY_BYTES) {
    throw new ContextInvariantError(
      "Exploration squash retainedSummary is empty or too large.",
      { bytes, maxBytes: MAX_EXPLORATION_SUMMARY_BYTES },
    );
  }
  return {
    scopeId: input.scopeId,
    sourceBranchId: input.sourceBranchId,
    disposition: "squash",
    retainedSummary,
    externalEffectsAssertion: input.externalEffectsAssertion,
    requestId,
    closedBy: input.closedBy,
  };
}

function validRequestId(value: string): string {
  const bytes = utf8Bytes(value);
  if (value.trim().length === 0 || bytes > MAX_CONTEXT_REQUEST_ID_BYTES) {
    throw new ContextInvariantError("requestId is empty or too large.", {
      bytes,
      maxBytes: MAX_CONTEXT_REQUEST_ID_BYTES,
    });
  }
  return value;
}

function openFingerprint(input: OpenWithActorInput): string {
  return canonicalJson({
    branchId: input.branchId,
    checkpointId: input.checkpointId,
    goal: input.goal,
    openedBy: input.openedBy,
  });
}

function closeFingerprint(input: NormalizedCloseInput): string {
  return canonicalJson({
    scopeId: input.scopeId,
    sourceBranchId: input.sourceBranchId,
    disposition: input.disposition,
    ...(input.disposition === "squash"
      ? {
          retainedSummary: input.retainedSummary,
          externalEffectsAssertion: input.externalEffectsAssertion,
        }
      : {}),
    closedBy: input.closedBy,
  });
}

function assertSameRequest(
  prior: ContextOperationRequest,
  operationKind: ContextOperationRequest["operationKind"],
  fingerprint: string,
): void {
  if (
    prior.operationKind !== operationKind ||
    prior.inputFingerprint !== fingerprint
  ) {
    throw new StoreConflictError(
      "operation request",
      prior.requestId,
      "requestId is already bound to a different operation",
    );
  }
}

function internalSquashRequestId(
  scopeId: ExplorationScopeId,
  closeRequestId: string,
): string {
  return `exploration-squash:${scopeId}:${closeRequestId}`;
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function requireEntity<T>(value: T | undefined, entity: string, id: string): T {
  if (value === undefined) throw new EntityNotFoundError(entity, id);
  return value;
}
