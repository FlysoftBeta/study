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
  ToolCallId,
} from "../model/ids.js";
import type { ReminderDelivery } from "../model/reminder.js";
import type { ContextStore, ContextStoreTx } from "../store/context-store.js";
import { requestFingerprint } from "../tool/request-fingerprint.js";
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

  /** Creates Reminder Blocks, delivery audits, and the injected Revision atomically. */
  public async deliverReminders(input: {
    readonly baseRevisionId: ContextRevisionId;
    readonly branchId: ExecutionBranchId;
    readonly anchor: ContextAnchor;
    readonly reminderIds: readonly string[];
  }): Promise<{
    readonly revision: ContextRevision;
    readonly deliveries: readonly ReminderDelivery[];
  }> {
    return this.store.transaction(async (tx) => {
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
      const index = this.anchors.resolveAnchor(
        base.blockIds,
        this.blocks(tx, base),
        input.anchor,
      );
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
      const insertedBlockIds = blocks.map((block) => block.id);
      const revision = this.newRevision(
        base.id,
        [
          ...base.blockIds.slice(0, index),
          ...insertedBlockIds,
          ...base.blockIds.slice(index),
        ],
        { kind: "insert", anchor: input.anchor, insertedBlockIds },
      );
      const deliveries = reminders.map((reminder, index): ReminderDelivery => {
        const blockId = insertedBlockIds[index];
        if (blockId === undefined) {
          throw new ContextInvariantError(
            "Reminder delivery is missing its injected Block.",
            {
              reminderId: reminder.id,
            },
          );
        }
        tx.updateReminder({
          ...reminder,
          status: "active",
          deliveryCount: reminder.deliveryCount + 1,
        });
        const delivery: ReminderDelivery = {
          id: this.ids.next("delivery"),
          reminderId: reminder.id,
          branchId: branch.id,
          blockId,
          insertedRevisionId: revision.id,
          modelCallId: null,
          ordinal: reminder.deliveryCount + 1,
          expiredRevisionId: null,
          createdAt: this.clock.now(),
        };
        tx.insertReminderDelivery(delivery);
        return delivery;
      });
      this.validator.validateTransition(tx, base, revision);
      tx.insertRevision(revision);
      return { revision, deliveries };
    });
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
    return this.transform(input.baseRevisionId, (tx, base) => {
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
      ]);
      if (removed.some((block) => !compactableKinds.has(block.kind))) {
        throw new ContextInvariantError(
          "Compaction can cover only low-authority historical Blocks.",
          {
            range: input.range,
            kinds: removed.map((block) => block.kind),
          },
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
      if (summary === undefined)
        throw new ContextInvariantError("Summary creation failed.");
      return {
        blockIds: [
          ...base.blockIds.slice(0, resolved.from),
          summary.id,
          ...base.blockIds.slice(resolved.through + 1),
        ],
        operation: {
          kind: "compaction",
          range: input.range,
          removedBlockIds: resolved.blockIds,
          summaryBlockId: summary.id,
        },
      };
    });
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
  }): Promise<ContextRevision> {
    return this.transform(input.baseRevisionId, (tx, base) => {
      const call = this.blocks(tx, base).find(
        (block): block is ToolCallBlock =>
          block.kind === "tool-call" && block.callId === input.callId,
      );
      if (call === undefined) {
        throw new ToolProtocolError(
          "Cannot bind an Observation to an unknown Tool Call.",
          {
            callId: input.callId,
          },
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
        observation.requestFingerprint !== expected
      ) {
        throw new ObservationMismatchError(
          input.callId,
          expected,
          observation.requestFingerprint,
        );
      }
      const [result] = this.createBlocks(tx, [
        {
          kind: "tool-result",
          callId: input.callId,
          observationId: input.observationId,
          resultKind: observation.resultKind,
          origin: { kind: "tool-binding", branchId: input.branchId },
        },
      ]);
      if (result === undefined)
        throw new ContextInvariantError("Tool Result creation failed.");
      return {
        blockIds: [...base.blockIds, result.id],
        operation: {
          kind: "bind-tool-observation",
          callId: input.callId,
          observationId: input.observationId,
          toolResultBlockId: result.id,
        },
      };
    });
  }

  /** Atomically marks a queued Steer applied and creates its single insertion Revision. */
  public async applySteer(input: {
    readonly baseRevisionId: ContextRevisionId;
    readonly steerId: string;
    readonly safePointId: string;
  }): Promise<ContextRevision> {
    return this.store.transaction(async (tx) => {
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
      if (steer.status === "applied") {
        const existingBlock = base.blockIds
          .map((id) => tx.getBlock(id))
          .find(
            (block) => block?.kind === "steer" && block.steerId === steer.id,
          );
        if (existingBlock !== undefined) return base;
        throw new ContextInvariantError(
          "Applied Steer is not present in the supplied base Context.",
          {
            steerId: steer.id,
          },
        );
      }
      if (
        steer.status !== "queued" ||
        safePoint.branchId !== steer.targetBranchId ||
        safePoint.runId !== steer.runId
      ) {
        throw new ContextInvariantError(
          "Steer and Safe Point do not belong to the same active branch.",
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
      if (block === undefined)
        throw new ContextInvariantError("Steer Block creation failed.");
      const revision = this.newRevision(base.id, [...base.blockIds, block.id], {
        kind: "insert",
        anchor: { kind: "tail" },
        insertedBlockIds: [block.id],
      });
      this.validator.validateTransition(tx, base, revision);
      tx.insertRevision(revision);
      return revision;
    });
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
