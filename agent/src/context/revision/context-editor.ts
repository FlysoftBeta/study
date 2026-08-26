import {
  BlockNotFoundError,
  ContextInvariantError,
  ContextNotFoundError,
  ObservationMismatchError,
  ToolProtocolError,
} from "../errors.js";
import type {
  ContextBlock,
  NewContextBlock,
  ToolCallBlock,
} from "../model/block.js";
import type {
  ContextAnchor,
  ContextOperation,
  ContextRange,
  ContextRevision,
} from "../model/context-revision.js";
import type {
  Clock,
  ContextBlockId,
  ContextRevisionId,
  ExecutionBranchId,
  IdGenerator,
  ModelCallId,
  ObservationId,
  PrefixCheckpointId,
  ToolCallId,
} from "../model/ids.js";
import type { Reminder, ReminderDelivery } from "../model/reminder.js";
import {
  isToolBindingEffect,
  type ToolBindingEffect,
} from "../model/tool-binding.js";
import type { ContextStore, ContextStoreTx } from "../store/context-store.js";
import {
  canonicalJson,
  requestFingerprint,
  toolCallRequestFingerprint,
} from "../tool/request-fingerprint.js";
import { findToolCallInRun } from "../tool/observation-service.js";
import { AnchorResolver } from "./anchor-resolver.js";
import {
  assertCompactionPreservesToolTransactions,
  ContextValidator,
} from "./context-validator.js";

/** Pure revision transformer; it never advances an Execution Branch cursor. */
export class ContextEditor {
  public constructor(
    private readonly store: ContextStore,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    private readonly anchors = new AnchorResolver(),
    private readonly validator = new ContextValidator(),
  ) {}

  /** Persists the root Revision; rejects reserved runtime-only Block kinds. */
  public async createInitial(input: {
    readonly blocks: readonly NewContextBlock[];
  }): Promise<ContextRevision> {
    this.assertNoReservedBlocks(input.blocks);
    return this.store.transaction(async (tx) => {
      const blocks = this.createBlocks(tx, input.blocks);
      const revision = this.newRevision(
        null,
        blocks.map((block) => block.id),
        { kind: "initial" },
      );
      this.validator.validateRevision(tx, revision);
      tx.insertRevision(revision);
      return revision;
    });
  }

  /** Appends newly created Blocks and returns a validated child Revision. */
  public async append(input: {
    readonly baseRevisionId: ContextRevisionId;
    readonly blocks: readonly NewContextBlock[];
  }): Promise<ContextRevision> {
    this.assertNoReservedBlocks(input.blocks);
    return this.transform(input.baseRevisionId, (tx, base) => {
      const blocks = this.createBlocks(tx, input.blocks);
      return {
        blockIds: [...base.blockIds, ...blocks.map((block) => block.id)],
        operation: {
          kind: "append",
          insertedBlockIds: blocks.map((block) => block.id),
        },
      };
    });
  }

  /** Appends already-created Turn input Blocks without duplicating their identity. */
  public async appendExisting(input: {
    readonly baseRevisionId: ContextRevisionId;
    readonly blockIds: readonly ContextBlockId[];
  }): Promise<ContextRevision> {
    return this.transform(input.baseRevisionId, (tx, base) => {
      for (const id of input.blockIds) {
        if (tx.getBlock(id) === undefined) throw new BlockNotFoundError(id);
      }
      return {
        blockIds: [...base.blockIds, ...input.blockIds],
        operation: { kind: "append", insertedBlockIds: [...input.blockIds] },
      };
    });
  }

  /** Inserts new Blocks at one uniquely resolved stable anchor. */
  public async insert(input: {
    readonly baseRevisionId: ContextRevisionId;
    readonly anchor: ContextAnchor;
    readonly blocks: readonly NewContextBlock[];
  }): Promise<ContextRevision> {
    this.assertNoReservedBlocks(input.blocks);
    return this.transform(input.baseRevisionId, (tx, base) => {
      const existing = this.blocks(tx, base);
      const index = this.anchors.resolveAnchor(
        base.blockIds,
        existing,
        input.anchor,
      );
      const blocks = this.createBlocks(tx, input.blocks);
      const insertedIds = blocks.map((block) => block.id);
      return {
        blockIds: [
          ...base.blockIds.slice(0, index),
          ...insertedIds,
          ...base.blockIds.slice(index),
        ],
        operation: {
          kind: "insert",
          anchor: input.anchor,
          insertedBlockIds: insertedIds,
        },
      };
    });
  }

  /**
   * Creates Reminder Blocks, delivery audits, and injected Revisions in an
   * existing transaction. The caller must advance the Branch cursor before
   * committing that same transaction: otherwise mutable delivery state could
   * become visible before the Branch can reach the injection.
   */
  public deliverRemindersInTransaction(
    tx: ContextStoreTx,
    input: {
      readonly baseRevisionId: ContextRevisionId;
      readonly branchId: ExecutionBranchId;
      readonly reminderIds: readonly string[];
    },
  ): {
    readonly revision: ContextRevision;
    readonly deliveries: readonly ReminderDelivery[];
  } {
    const base = tx.getRevision(input.baseRevisionId);
    if (base === undefined)
      throw new ContextNotFoundError(input.baseRevisionId);
    const branch = tx.getBranch(input.branchId);
    if (branch === undefined || branch.contextRevisionId !== base.id) {
      throw new ContextInvariantError(
        "Reminder delivery requires the Branch's current base Revision.",
        {
          branchId: input.branchId,
          baseRevisionId: base.id,
        },
      );
    }
    const reminders = input.reminderIds.map((id) => {
      const reminder = tx.getReminder(id);
      if (
        reminder === undefined ||
        reminder.runId !== branch.runId ||
        reminder.status !== "scheduled"
      ) {
        throw new ContextInvariantError(
          "Reminder is not scheduled for the target Branch's Run.",
          {
            reminderId: id,
            branchId: branch.id,
          },
        );
      }
      return reminder;
    });

    // Allocate Blocks in scheduler order even when different placements require
    // separate Revisions. This preserves authority/createdAt/ID ordering.
    const blocks = this.createBlocks(
      tx,
      reminders.map((reminder) => ({
        kind: "reminder",
        reminderId: reminder.id,
        authority: reminder.authority,
        content: reminder.content,
        origin: { kind: "reminder-delivery" },
      })),
    );
    const grouped = new Map<
      string,
      {
        readonly anchor: ContextAnchor;
        readonly entries: Array<{
          readonly reminder: Reminder;
          readonly blockId: ContextBlockId;
        }>;
      }
    >();
    reminders.forEach((reminder, index) => {
      const block = blocks[index];
      if (block === undefined) {
        throw new ContextInvariantError(
          "Reminder delivery is missing its injected Block.",
          { reminderId: reminder.id },
        );
      }
      const key = canonicalJson(reminder.placement);
      const group = grouped.get(key) ?? {
        anchor: reminder.placement,
        entries: [],
      };
      group.entries.push({ reminder, blockId: block.id });
      grouped.set(key, group);
    });

    let current = base;
    const deliveriesByReminderId = new Map<string, ReminderDelivery>();
    for (const group of grouped.values()) {
      const index = this.anchors.resolveAnchor(
        current.blockIds,
        this.blocks(tx, current),
        group.anchor,
      );
      const insertedBlockIds = group.entries.map((entry) => entry.blockId);
      const revision = this.newRevision(
        current.id,
        [
          ...current.blockIds.slice(0, index),
          ...insertedBlockIds,
          ...current.blockIds.slice(index),
        ],
        { kind: "insert", anchor: group.anchor, insertedBlockIds },
      );
      for (const entry of group.entries) {
        tx.updateReminder({
          ...entry.reminder,
          status: "active",
          deliveryCount: entry.reminder.deliveryCount + 1,
        });
        const delivery: ReminderDelivery = {
          id: this.ids.next("delivery"),
          reminderId: entry.reminder.id,
          branchId: branch.id,
          blockId: entry.blockId,
          insertedRevisionId: revision.id,
          modelCallId: null,
          ordinal: entry.reminder.deliveryCount + 1,
          expiredRevisionId: null,
          createdAt: this.clock.now(),
        };
        tx.insertReminderDelivery(delivery);
        deliveriesByReminderId.set(entry.reminder.id, delivery);
      }
      this.validator.validateTransition(tx, current, revision);
      tx.insertRevision(revision);
      current = revision;
    }

    const deliveries = reminders.map((reminder): ReminderDelivery => {
      const delivery = deliveriesByReminderId.get(reminder.id);
      if (delivery === undefined) {
        throw new ContextInvariantError(
          "Reminder delivery audit creation failed.",
          { reminderId: reminder.id },
        );
      }
      return delivery;
    });
    return { revision: current, deliveries };
  }

  /** Replaces an inclusive range without allowing intervention or authority bypass. */
  public async replace(input: {
    readonly baseRevisionId: ContextRevisionId;
    readonly range: ContextRange;
    readonly blocks: readonly NewContextBlock[];
  }): Promise<ContextRevision> {
    this.assertNoReservedBlocks(input.blocks);
    return this.transform(input.baseRevisionId, (tx, base) => {
      const resolved = this.anchors.resolveRange(base.blockIds, input.range);
      const removed = resolved.blockIds.map(
        (id) => tx.getBlock(id) as ContextBlock,
      );
      if (
        removed.some(
          (block) => block.kind === "reminder" || block.kind === "steer",
        )
      ) {
        throw new ContextInvariantError(
          "Generic replace cannot remove Reminder or Steer Blocks.",
          {
            range: input.range,
          },
        );
      }
      const blocks = this.createBlocks(tx, input.blocks);
      const insertedIds = blocks.map((block) => block.id);
      return {
        blockIds: [
          ...base.blockIds.slice(0, resolved.from),
          ...insertedIds,
          ...base.blockIds.slice(resolved.through + 1),
        ],
        operation: {
          kind: "replace",
          range: input.range,
          removedBlockIds: resolved.blockIds,
          insertedBlockIds: insertedIds,
        },
      };
    });
  }

  /** Replaces only compactable history with a provenance-rich low-authority Summary. */
  public async compact(input: {
    readonly baseRevisionId: ContextRevisionId;
    readonly range: ContextRange;
    readonly summary: {
      readonly content: string;
      readonly generatorModelCallId?: ModelCallId;
    };
  }): Promise<ContextRevision> {
    return this.store.transaction(async (tx) =>
      this.compactInTransaction(tx, input),
    );
  }

  /** Creates one validated Compaction Revision in the caller's transaction. */
  public compactInTransaction(
    tx: ContextStoreTx,
    input: {
      readonly baseRevisionId: ContextRevisionId;
      readonly range: ContextRange;
      readonly summary: {
        readonly content: string;
        readonly generatorModelCallId?: ModelCallId;
      };
    },
  ): ContextRevision {
    const base = tx.getRevision(input.baseRevisionId);
    if (base === undefined)
      throw new ContextNotFoundError(input.baseRevisionId);
    const resolved = this.anchors.resolveRange(base.blockIds, input.range);
    const removed = resolved.blockIds.map(
      (id) => tx.getBlock(id) as ContextBlock,
    );
    const compactableKinds = new Set<ContextBlock["kind"]>([
      "user-message",
      "assistant-message",
      "tool-call",
      "tool-result",
      "historical-summary",
      "exploration-summary",
    ]);
    if (removed.some((block) => !compactableKinds.has(block.kind))) {
      throw new ContextInvariantError(
        "Compaction can cover only low-authority historical Blocks.",
        { range: input.range, kinds: removed.map((block) => block.kind) },
      );
    }
    const removedIds = resolved.blockIds;
    const candidateBlocks = this.blocks(tx, base).filter(
      (block) => !removedIds.includes(block.id),
    );
    assertCompactionPreservesToolTransactions(
      this.blocks(tx, base),
      removedIds,
      candidateBlocks,
    );
    const [summary] = this.createBlocks(tx, [
      {
        kind: "historical-summary",
        content: input.summary.content,
        coveredBlockIds: resolved.blockIds,
        origin: {
          kind: "compaction",
          sourceRevisionId: base.id,
          generatorModelCallId: input.summary.generatorModelCallId ?? null,
        },
      },
    ]);
    if (summary === undefined) {
      throw new ContextInvariantError("Summary creation failed.");
    }
    const revision = this.newRevision(
      base.id,
      [
        ...base.blockIds.slice(0, resolved.from),
        summary.id,
        ...base.blockIds.slice(resolved.through + 1),
      ],
      {
        kind: "compaction",
        range: input.range,
        removedBlockIds: resolved.blockIds,
        summaryBlockId: summary.id,
      },
    );
    this.validator.validateTransition(tx, base, revision);
    tx.insertRevision(revision);
    return revision;
  }

  /**
   * Creates the Prefix-derived result Revision inside the caller's transaction.
   * The caller owns result Branch creation and source supersession so those
   * audit facts cannot become visible independently of this immutable Revision.
   */
  public createPrefixSquashInTransaction(
    tx: ContextStoreTx,
    input: {
      readonly prefixRevisionId: ContextRevisionId;
      readonly checkpointId: PrefixCheckpointId;
      readonly sourceBranchId: ExecutionBranchId;
      readonly sourceHeadRevisionId: ContextRevisionId;
      readonly mode:
        | { readonly kind: "discard" }
        | { readonly kind: "summary"; readonly content: string };
    },
  ): {
    readonly revision: ContextRevision;
    readonly summaryBlock: ContextBlock | null;
  } {
    const prefix = tx.getRevision(input.prefixRevisionId);
    if (prefix === undefined) {
      throw new ContextNotFoundError(input.prefixRevisionId);
    }
    const summaryBlock =
      input.mode.kind === "discard"
        ? null
        : (this.createBlocks(tx, [
            {
              kind: "exploration-summary",
              content: input.mode.content,
              origin: {
                kind: "prefix-squash",
                checkpointId: input.checkpointId,
                sourceBranchId: input.sourceBranchId,
                sourceHeadRevisionId: input.sourceHeadRevisionId,
              },
            },
          ])[0] ?? null);
    if (input.mode.kind === "summary" && summaryBlock === null) {
      throw new ContextInvariantError(
        "Exploration Summary Block creation failed.",
      );
    }
    const revision = this.newRevision(
      prefix.id,
      summaryBlock === null
        ? prefix.blockIds
        : [...prefix.blockIds, summaryBlock.id],
      {
        kind: "prefix-squash",
        checkpointId: input.checkpointId,
        sourceBranchId: input.sourceBranchId,
        sourceHeadRevisionId: input.sourceHeadRevisionId,
        mode: input.mode.kind,
        summaryBlockId: summaryBlock?.id ?? null,
      },
    );
    this.validator.validateTransition(tx, prefix, revision);
    tx.insertRevision(revision);
    return { revision, summaryBlock };
  }

  /** Expires only injected Reminder Blocks while preserving the consumed input Revision. */
  public async removeBlocks(input: {
    readonly baseRevisionId: ContextRevisionId;
    readonly blockIds: readonly ContextBlockId[];
    readonly reason: "expire-injection";
  }): Promise<ContextRevision> {
    return this.transform(input.baseRevisionId, (_tx, base) => {
      const removing = new Set(input.blockIds);
      if (
        removing.size !== input.blockIds.length ||
        input.blockIds.some((id) => !base.blockIds.includes(id))
      ) {
        throw new ContextInvariantError(
          "Expiry removal must name unique Blocks in the base Context.",
          {
            blockIds: input.blockIds,
          },
        );
      }
      const invalid = input.blockIds.find(
        (id) => _tx.getBlock(id)?.kind !== "reminder",
      );
      if (invalid !== undefined) {
        throw new ContextInvariantError(
          "Expiry removal accepts only Reminder Blocks.",
          {
            blockId: invalid,
          },
        );
      }
      return {
        blockIds: base.blockIds.filter((id) => !removing.has(id)),
        operation: { kind: input.reason, removedBlockIds: [...input.blockIds] },
      };
    });
  }

  /** Validates and binds one compatible Observation as this Context's sole Tool Result. */
  public async bindToolObservation(input: {
    readonly baseRevisionId: ContextRevisionId;
    readonly branchId: ExecutionBranchId;
    readonly callId: ToolCallId;
    readonly observationId: ObservationId;
    readonly bindingEffect: ToolBindingEffect;
  }): Promise<ContextRevision> {
    return this.store.transaction(async (tx) =>
      this.bindToolObservationInTransaction(tx, input),
    );
  }

  /** Binds a Tool Observation without opening a nested store transaction. */
  public bindToolObservationInTransaction(
    tx: ContextStoreTx,
    input: {
      readonly baseRevisionId: ContextRevisionId;
      readonly branchId: ExecutionBranchId;
      readonly callId: ToolCallId;
      readonly observationId: ObservationId;
      readonly bindingEffect: ToolBindingEffect;
    },
  ): ContextRevision {
    const base = tx.getRevision(input.baseRevisionId);
    if (base === undefined)
      throw new ContextNotFoundError(input.baseRevisionId);
    const call = this.blocks(tx, base).find(
      (block): block is ToolCallBlock =>
        block.kind === "tool-call" && block.callId === input.callId,
    );
    if (call === undefined) {
      throw new ToolProtocolError(
        "Cannot bind an Observation to an unknown Tool Call.",
        { callId: input.callId },
      );
    }
    const observation = tx.getObservation(input.observationId);
    if (observation === undefined) {
      throw new ToolProtocolError("Cannot bind an unknown Observation.", {
        observationId: input.observationId,
      });
    }
    const expected = requestFingerprint({
      toolName: call.toolName,
      arguments: call.arguments,
      toolRevision: call.toolRevision,
      ...(call.environmentIdentity === undefined
        ? {}
        : { environmentIdentity: call.environmentIdentity }),
    });
    if (
      observation.provenance.kind !== "synthetic" &&
      observation.provenance.kind !== "context-control" &&
      observation.requestFingerprint !== expected
    ) {
      throw new ObservationMismatchError(
        input.callId,
        expected,
        observation.requestFingerprint,
      );
    }
    assertTrustedBindingEffect(tx, {
      call,
      observation,
      bindingEffect: input.bindingEffect,
    });
    const [result] = this.createBlocks(tx, [
      {
        kind: "tool-result",
        callId: input.callId,
        observationId: input.observationId,
        resultKind: observation.resultKind,
        origin: {
          kind: "tool-binding",
          branchId: input.branchId,
          effect: structuredClone(input.bindingEffect),
        },
      },
    ]);
    if (result === undefined) {
      throw new ContextInvariantError("Tool Result creation failed.");
    }
    const revision = this.newRevision(base.id, [...base.blockIds, result.id], {
      kind: "bind-tool-observation",
      callId: input.callId,
      observationId: input.observationId,
      toolResultBlockId: result.id,
    });
    this.validator.validateTransition(tx, base, revision);
    tx.insertRevision(revision);
    return revision;
  }

  /**
   * Applies one Steer inside the caller's transaction. The caller must advance
   * the target Branch cursor in that transaction so an applied Steer can never
   * become durable while its instruction Revision remains unreachable.
   */
  public applySteerInTransaction(
    tx: ContextStoreTx,
    input: {
      readonly baseRevisionId: ContextRevisionId;
      readonly steerId: string;
      readonly safePointId: string;
    },
  ): ContextRevision {
    const base = tx.getRevision(input.baseRevisionId);
    if (base === undefined)
      throw new ContextNotFoundError(input.baseRevisionId);
    const steer = tx.getSteer(input.steerId);
    const safePoint = tx.getSafePoint(input.safePointId);
    if (steer === undefined || safePoint === undefined) {
      throw new ContextInvariantError(
        "Steer application requires real Steer and Safe Point entities.",
        {
          steerId: input.steerId,
          safePointId: input.safePointId,
        },
      );
    }
    const branch = tx.getBranch(steer.targetBranchId);
    if (branch === undefined || branch.contextRevisionId !== base.id) {
      throw new ContextInvariantError(
        "Steer application requires the target Branch's current base Revision.",
        {
          steerId: steer.id,
          branchId: steer.targetBranchId,
          baseRevisionId: base.id,
        },
      );
    }
    if (
      steer.status !== "queued" ||
      branch.runId !== steer.runId ||
      safePoint.branchId !== branch.id ||
      safePoint.runId !== branch.runId
    ) {
      throw new ContextInvariantError(
        "Queued Steer and Safe Point must belong to the same Branch and Run.",
        {
          steerId: steer.id,
          safePointId: safePoint.id,
        },
      );
    }
    tx.updateSteer({
      ...steer,
      status: "applied",
      appliedAt: this.clock.now(),
      appliedAtSafePointId: safePoint.id,
    });
    const [block] = this.createBlocks(tx, [
      {
        kind: "steer",
        steerId: steer.id,
        content: steer.content,
        origin: { kind: "applied-steer", safePointId: safePoint.id },
      },
    ]);
    if (block === undefined) {
      throw new ContextInvariantError("Steer Block creation failed.");
    }
    const revision = this.newRevision(base.id, [...base.blockIds, block.id], {
      kind: "insert",
      anchor: { kind: "tail" },
      insertedBlockIds: [block.id],
    });
    this.validator.validateTransition(tx, base, revision);
    tx.insertRevision(revision);
    return revision;
  }

  private async transform(
    baseRevisionId: ContextRevisionId,
    edit: (
      tx: ContextStoreTx,
      base: ContextRevision,
    ) => {
      readonly blockIds: readonly ContextBlockId[];
      readonly operation: ContextOperation;
    },
  ): Promise<ContextRevision> {
    return this.store.transaction(async (tx) => {
      const base = tx.getRevision(baseRevisionId);
      if (base === undefined) throw new ContextNotFoundError(baseRevisionId);
      const edited = edit(tx, base);
      const revision = this.newRevision(
        base.id,
        edited.blockIds,
        edited.operation,
      );
      this.validator.validateTransition(tx, base, revision);
      tx.insertRevision(revision);
      return revision;
    });
  }

  private createBlocks(
    tx: ContextStoreTx,
    inputs: readonly NewContextBlock[],
  ): ContextBlock[] {
    return inputs.map((input) => {
      const block = {
        ...structuredClone(input),
        id: this.ids.next("block"),
        createdAt: this.clock.now(),
      } as ContextBlock;
      tx.insertBlock(block);
      return block;
    });
  }

  private assertNoReservedBlocks(blocks: readonly NewContextBlock[]): void {
    const reserved = blocks.find(
      (block) =>
        block.kind === "historical-summary" ||
        block.kind === "exploration-summary" ||
        block.kind === "reminder" ||
        block.kind === "steer" ||
        block.kind === "tool-result",
    );
    if (reserved !== undefined) {
      throw new ContextInvariantError(
        `Block kind '${reserved.kind}' must be created by its dedicated revision operation.`,
        { kind: reserved.kind },
      );
    }
  }

  private blocks(
    tx: ContextStoreTx,
    revision: ContextRevision,
  ): readonly ContextBlock[] {
    return revision.blockIds.map((id) => {
      const block = tx.getBlock(id);
      if (block === undefined) throw new BlockNotFoundError(id);
      return block;
    });
  }

  private newRevision(
    parentRevisionId: ContextRevisionId | null,
    blockIds: readonly ContextBlockId[],
    operation: ContextOperation,
  ): ContextRevision {
    return {
      id: this.ids.next("revision"),
      parentRevisionId,
      blockIds: [...blockIds],
      operation: structuredClone(operation),
      createdAt: this.clock.now(),
    };
  }
}

function assertTrustedBindingEffect(
  view: ContextStoreTx,
  input: {
    readonly call: ToolCallBlock;
    readonly observation: {
      readonly id: string;
      readonly requestFingerprint: string;
      readonly provenance: { readonly kind: string };
    };
    readonly bindingEffect: ToolBindingEffect;
  },
): void {
  if (!isToolBindingEffect(input.bindingEffect)) {
    throw new ContextInvariantError(
      "Tool Result binding effect is missing or malformed.",
      { callId: input.call.callId },
    );
  }
  const effect = input.bindingEffect;
  if (effect.kind !== "replayed") return;
  if (effect.sourceObservationId !== input.observation.id) {
    throw new ContextInvariantError(
      "Replayed binding sourceObservationId must equal the bound Observation.",
      {
        sourceObservationId: effect.sourceObservationId,
        observationId: input.observation.id,
      },
    );
  }
  if (effect.sourceRunId === undefined || effect.sourceCallId === undefined) {
    return;
  }
  const sourceCall = findToolCallInRun(
    view,
    effect.sourceRunId,
    effect.sourceCallId,
  );
  if (sourceCall === undefined) {
    throw new ContextInvariantError(
      "Replayed binding sourceCallId does not belong to sourceRunId.",
      {
        sourceRunId: effect.sourceRunId,
        sourceCallId: effect.sourceCallId,
      },
    );
  }
  if (
    input.observation.provenance.kind === "synthetic" ||
    input.observation.provenance.kind === "context-control"
  ) {
    return;
  }
  const sourceExpected = toolCallRequestFingerprint(sourceCall);
  if (sourceExpected !== input.observation.requestFingerprint) {
    throw new ObservationMismatchError(
      effect.sourceCallId,
      sourceExpected,
      input.observation.requestFingerprint,
    );
  }
}
