import {
  ContextInvariantError,
  EntityNotFoundError,
  InvalidRunStateTransitionError,
  PrefixSquashRetentionPolicyError,
  StoreConflictError,
} from "../errors.js";
import type { ContextBlock } from "../model/block.js";
import type { ContextRevision } from "../model/context-revision.js";
import type { ExecutionBranch } from "../model/execution.js";
import type {
  Clock,
  ContextRevisionId,
  ExecutionBranchId,
  IdGenerator,
  PrefixCheckpointId,
  PrefixSquashId,
  RunId,
} from "../model/ids.js";
import {
  MAX_EXPLORATION_SUMMARY_BYTES,
  type PrefixCheckpoint,
  type PrefixSquashRecord,
  type PrefixSquashResult,
} from "../model/prefix-squash.js";
import type { ContextEditor } from "../revision/context-editor.js";
import { ContextValidator } from "../revision/context-validator.js";
import { revisionPath } from "../revision/revision-lineage.js";
import type { BranchOperationCoordinator } from "../runtime/branch-operation-coordinator.js";
import type {
  ContextStore,
  ContextStoreTx,
  ContextStoreView,
} from "../store/context-store.js";
import { canonicalJson } from "../tool/request-fingerprint.js";

/** Public write input for the manual v1 Prefix Squash primitive. */
export interface SquashToPrefixInput {
  readonly requestId: string;
  readonly checkpointId: PrefixCheckpointId;
  readonly sourceBranchId: ExecutionBranchId;
  readonly expectedSourceHeadRevisionId: ContextRevisionId;
  readonly mode:
    | { readonly kind: "discard" }
    | { readonly kind: "summary"; readonly content: string };
  readonly externalEffectsAssertion: "none-or-read-only";
}

const RETAINED_SUFFIX_KINDS = new Set<ContextBlock["kind"]>([
  "assistant-message",
  "tool-call",
  "tool-result",
  "historical-summary",
  "exploration-summary",
]);

/**
 * Owns checkpoint validation, lineage proof, retention barriers, and the one
 * atomic transaction that creates a Prefix-derived result without moving the
 * source cursor.
 */
export class PrefixSquashService {
  public constructor(
    private readonly store: ContextStore,
    private readonly editor: ContextEditor,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    private readonly coordinator: BranchOperationCoordinator,
    private readonly validator = new ContextValidator(),
  ) {}

  /** Captures only a closed, active Branch cursor at an approved stable state. */
  public async createPrefixCheckpoint(input: {
    readonly branchId: ExecutionBranchId;
  }): Promise<PrefixCheckpoint> {
    return this.coordinator.runExclusive(input.branchId, () =>
      this.store.transaction(async (tx) => {
        const branch = requireEntity(
          tx.getBranch(input.branchId),
          "branch",
          input.branchId,
        );
        this.assertActiveBranch(tx, branch, "Prefix Checkpoint creation");
        if (
          branch.state.kind !== "ready-for-model" &&
          branch.state.kind !== "tool-result-committed"
        ) {
          throw new InvalidRunStateTransitionError(
            branch.state.kind,
            "prefix-checkpoint",
          );
        }
        const revision = requireEntity(
          tx.getRevision(branch.contextRevisionId),
          "revision",
          branch.contextRevisionId,
        );
        this.validator.validateForModel(tx, revision);
        const checkpoint: PrefixCheckpoint = {
          id: this.ids.next("checkpoint") as PrefixCheckpointId,
          runId: branch.runId,
          branchId: branch.id,
          contextRevisionId: revision.id,
          branchStateKind: branch.state.kind,
          origin: { kind: "manual" },
          createdAt: this.clock.now(),
        };
        tx.insertPrefixCheckpoint(checkpoint);
        return checkpoint;
      }),
    );
  }

  /**
   * Ensures one candidate Prefix for the exact provider input Revision. It is
   * called after interventions settle and inside ModelCall preparation, making
   * the checkpoint and `ModelCall.inputContextRevisionId` identical facts.
   */
  public ensureModelInputCandidateInTransaction(
    tx: ContextStoreTx,
    branch: ExecutionBranch,
  ): PrefixCheckpoint {
    const prior = tx
      .listPrefixCheckpointsByRun(branch.runId)
      .find(
        (checkpoint) =>
          checkpoint.branchId === branch.id &&
          checkpoint.contextRevisionId === branch.contextRevisionId &&
          checkpoint.origin?.kind === "model-input-candidate",
      );
    if (prior !== undefined) return prior;
    this.assertActiveBranch(
      tx,
      branch,
      "model-input Prefix candidate creation",
    );
    if (
      branch.state.kind !== "ready-for-model" &&
      branch.state.kind !== "tool-result-committed" &&
      branch.state.kind !== "model-output-committed"
    ) {
      throw new InvalidRunStateTransitionError(
        branch.state.kind,
        "model-input-prefix-candidate",
      );
    }
    const revision = requireEntity(
      tx.getRevision(branch.contextRevisionId),
      "revision",
      branch.contextRevisionId,
    );
    this.validator.validateForModel(tx, revision);
    const checkpoint: PrefixCheckpoint = {
      id: this.ids.next("checkpoint") as PrefixCheckpointId,
      runId: branch.runId,
      branchId: branch.id,
      contextRevisionId: revision.id,
      branchStateKind: branch.state.kind,
      origin: {
        kind: "model-input-candidate",
        branchId: branch.id,
        contextRevisionId: revision.id,
      },
      createdAt: this.clock.now(),
    };
    tx.insertPrefixCheckpoint(checkpoint);
    return checkpoint;
  }

  /** Squashes one closed exploration into a new active Branch from its Prefix. */
  public async squashToPrefix(
    input: SquashToPrefixInput,
  ): Promise<PrefixSquashResult> {
    this.validateInput(input);
    return this.coordinator.runExclusive(input.sourceBranchId, async () => {
      const expected = await this.store.read(async (view) =>
        requireEntity(
          view.getBranch(input.sourceBranchId),
          "branch",
          input.sourceBranchId,
        ),
      );
      return this.store.transaction(async (tx) =>
        this.squashToPrefixInTransaction(tx, input, expected),
      );
    });
  }

  /**
   * Commits Prefix Squash inside an existing transaction. Exploration close
   * uses this path so protocol closure, squash, and Scope closure are atomic.
   */
  public squashToPrefixInTransaction(
    tx: ContextStoreTx,
    input: SquashToPrefixInput,
    expectedSource?: ExecutionBranch,
  ): PrefixSquashResult {
    this.validateInput(input);
    const prior = tx.getPrefixSquashByRequestId(input.requestId);
    if (prior !== undefined) return this.idempotentResult(tx, prior, input);

    const source = requireEntity(
      tx.getBranch(input.sourceBranchId),
      "branch",
      input.sourceBranchId,
    );
    this.assertExpectedSource(source, expectedSource ?? source, input);
    this.assertActiveBranch(tx, source, "Prefix Squash");
    if (
      source.state.kind === "model-streaming" ||
      source.state.kind === "tool-pending" ||
      source.state.kind === "tool-running"
    ) {
      throw new InvalidRunStateTransitionError(
        source.state.kind,
        "prefix-squash",
      );
    }

    const checkpoint = requireEntity(
      tx.getPrefixCheckpoint(input.checkpointId),
      "prefix checkpoint",
      input.checkpointId,
    );
    if (checkpoint.runId !== source.runId) {
      throw new ContextInvariantError(
        "Prefix Checkpoint and source Branch must belong to the same Run.",
        {
          checkpointId: checkpoint.id,
          checkpointRunId: checkpoint.runId,
          sourceBranchId: source.id,
          sourceRunId: source.runId,
        },
      );
    }
    const sourceHead = requireEntity(
      tx.getRevision(input.expectedSourceHeadRevisionId),
      "revision",
      input.expectedSourceHeadRevisionId,
    );
    this.validator.validateForModel(tx, sourceHead);
    const path = revisionPath(tx, checkpoint.contextRevisionId, sourceHead.id);
    this.assertRetentionBarrier(tx, path.slice(1));

    const edited = this.editor.createPrefixSquashInTransaction(tx, {
      prefixRevisionId: checkpoint.contextRevisionId,
      checkpointId: checkpoint.id,
      sourceBranchId: source.id,
      sourceHeadRevisionId: sourceHead.id,
      mode: input.mode,
    });
    const squashId = this.ids.next("squash") as PrefixSquashId;
    const resultBranch: ExecutionBranch = {
      id: this.ids.next("branch"),
      runId: source.runId,
      parentBranchId: source.id,
      forkReason: "prefix-squash",
      contextRevisionId: edited.revision.id,
      state: { kind: "ready-for-model" },
      disposition: { kind: "active" },
      createdAt: this.clock.now(),
    };
    const record: PrefixSquashRecord = {
      id: squashId,
      requestId: input.requestId,
      runId: source.runId,
      checkpointId: checkpoint.id,
      sourceBranchId: source.id,
      sourceHeadRevisionId: sourceHead.id,
      resultBranchId: resultBranch.id,
      resultRevisionId: edited.revision.id,
      mode: input.mode.kind,
      summaryBlockId: edited.summaryBlock?.id ?? null,
      externalEffectsAssertion: input.externalEffectsAssertion,
      createdAt: this.clock.now(),
    };
    tx.insertBranch(resultBranch);
    tx.insertPrefixSquash(record);
    const supersededSource: ExecutionBranch = {
      ...source,
      disposition: {
        kind: "superseded-by-squash",
        squashId,
        resultBranchId: resultBranch.id,
      },
    };
    tx.updateBranch(supersededSource);
    return {
      checkpoint,
      record,
      sourceBranch: supersededSource,
      resultBranch,
      resultRevision: edited.revision,
    };
  }

  public async getPrefixCheckpoint(
    id: PrefixCheckpointId,
  ): Promise<PrefixCheckpoint> {
    return this.store.read(async (view) =>
      requireEntity(view.getPrefixCheckpoint(id), "prefix checkpoint", id),
    );
  }

  public async getPrefixSquash(
    id: PrefixSquashId,
  ): Promise<PrefixSquashRecord> {
    return this.store.read(async (view) =>
      requireEntity(view.getPrefixSquash(id), "prefix squash", id),
    );
  }

  public async listPrefixSquashesByRun(
    runId: RunId,
  ): Promise<readonly PrefixSquashRecord[]> {
    return this.store.read(async (view) => {
      requireEntity(view.getRun(runId), "run", runId);
      return view.listPrefixSquashesByRun(runId);
    });
  }

  private assertActiveBranch(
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
    if (branch.disposition.kind === "superseded-by-squash") {
      throw new StoreConflictError(
        "branch",
        branch.id,
        `${operation} is unavailable because squash '${branch.disposition.squashId}' superseded it`,
      );
    }
  }

  /** CAS protects both logical cursor and execution state before supersession. */
  private assertExpectedSource(
    current: ExecutionBranch,
    expected: ExecutionBranch,
    input: SquashToPrefixInput,
  ): void {
    if (
      current.contextRevisionId !== input.expectedSourceHeadRevisionId ||
      current.contextRevisionId !== expected.contextRevisionId ||
      canonicalJson(current.state) !== canonicalJson(expected.state) ||
      canonicalJson(current.disposition) !== canonicalJson(expected.disposition)
    ) {
      throw new StoreConflictError(
        "branch",
        current.id,
        "Prefix Squash expected a different source cursor, state, or disposition",
      );
    }
  }

  /**
   * Inspects every operation on the suffix path, including Blocks later removed
   * by expiry or replacement. Final Block snapshots alone would miss transient
   * Reminder and Steer deliveries that already influenced the exploration.
   */
  private assertRetentionBarrier(
    view: ContextStoreView,
    suffix: readonly ContextRevision[],
  ): void {
    const offenses: Array<{
      readonly revisionId: ContextRevisionId;
      readonly block: ContextBlock;
    }> = [];
    for (const revision of suffix) {
      for (const blockId of operationBlockIds(revision)) {
        const block = requireEntity(view.getBlock(blockId), "block", blockId);
        if (!RETAINED_SUFFIX_KINDS.has(block.kind)) {
          offenses.push({ revisionId: revision.id, block });
        }
      }
    }
    if (offenses.length === 0) return;
    throw new PrefixSquashRetentionPolicyError({
      offendingRevisionIds: unique(offenses.map((value) => value.revisionId)),
      offendingBlockIds: unique(offenses.map((value) => value.block.id)),
      offendingKinds: unique(offenses.map((value) => value.block.kind)),
    });
  }

  private idempotentResult(
    view: ContextStoreView,
    record: PrefixSquashRecord,
    input: SquashToPrefixInput,
  ): PrefixSquashResult {
    const summaryBlock =
      record.summaryBlockId === null
        ? null
        : requireEntity(
            view.getBlock(record.summaryBlockId),
            "block",
            record.summaryBlockId,
          );
    if (summaryBlock !== null && summaryBlock.kind !== "exploration-summary") {
      throw new ContextInvariantError(
        "Prefix Squash audit references a non-exploration Summary Block.",
        { blockId: summaryBlock.id, kind: summaryBlock.kind },
      );
    }
    const summaryContent = summaryBlock?.content ?? null;
    const requestedSummary =
      input.mode.kind === "summary" ? input.mode.content : null;
    if (
      record.checkpointId !== input.checkpointId ||
      record.sourceBranchId !== input.sourceBranchId ||
      record.sourceHeadRevisionId !== input.expectedSourceHeadRevisionId ||
      record.mode !== input.mode.kind ||
      summaryContent !== requestedSummary ||
      record.externalEffectsAssertion !== input.externalEffectsAssertion
    ) {
      throw new StoreConflictError(
        "prefix squash request",
        input.requestId,
        "requestId is already bound to a different request",
      );
    }
    return {
      checkpoint: requireEntity(
        view.getPrefixCheckpoint(record.checkpointId),
        "prefix checkpoint",
        record.checkpointId,
      ),
      record,
      sourceBranch: requireEntity(
        view.getBranch(record.sourceBranchId),
        "branch",
        record.sourceBranchId,
      ),
      resultBranch: requireEntity(
        view.getBranch(record.resultBranchId),
        "branch",
        record.resultBranchId,
      ),
      resultRevision: requireEntity(
        view.getRevision(record.resultRevisionId),
        "revision",
        record.resultRevisionId,
      ),
    };
  }

  private validateInput(input: SquashToPrefixInput): void {
    if (input.requestId.trim().length === 0) {
      throw new ContextInvariantError(
        "Prefix Squash requestId must be a non-empty string.",
      );
    }
    if (input.externalEffectsAssertion !== "none-or-read-only") {
      throw new ContextInvariantError(
        "Prefix Squash requires the explicit none-or-read-only external-effects assertion.",
      );
    }
    if (input.mode.kind !== "summary") return;
    const bytes = new TextEncoder().encode(input.mode.content).byteLength;
    if (input.mode.content.trim().length === 0) {
      throw new ContextInvariantError(
        "Exploration Summary content must be non-empty.",
      );
    }
    if (bytes > MAX_EXPLORATION_SUMMARY_BYTES) {
      throw new ContextInvariantError(
        "Exploration Summary exceeds the Prefix Squash size limit.",
        { bytes, maxBytes: MAX_EXPLORATION_SUMMARY_BYTES },
      );
    }
  }
}

function operationBlockIds(revision: ContextRevision): readonly string[] {
  const operation = revision.operation;
  switch (operation.kind) {
    case "initial":
      return revision.blockIds;
    case "append":
    case "insert":
      return operation.insertedBlockIds;
    case "replace":
      return [...operation.removedBlockIds, ...operation.insertedBlockIds];
    case "compaction":
      return [...operation.removedBlockIds, operation.summaryBlockId];
    case "expire-injection":
      return operation.removedBlockIds;
    case "bind-tool-observation":
      return [operation.toolResultBlockId];
    case "prefix-squash":
      return operation.summaryBlockId === null
        ? []
        : [operation.summaryBlockId];
  }
}

function unique<T>(values: readonly T[]): readonly T[] {
  return [...new Set(values)];
}

function requireEntity<T>(value: T | undefined, entity: string, id: string): T {
  if (value === undefined) throw new EntityNotFoundError(entity, id);
  return value;
}
