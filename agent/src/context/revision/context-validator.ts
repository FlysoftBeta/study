import {
  BlockNotFoundError,
  ContextInvariantError,
  ToolProtocolError,
} from "../errors.js";
import type { ContextBlock } from "../model/block.js";
import type { ContextRevision } from "../model/context-revision.js";
import type { ExecutionBranch } from "../model/execution.js";
import type { ToolCallId } from "../model/ids.js";
import type { ContextStoreView } from "../store/context-store.js";

/** Returns the Tool Calls in this Context that do not yet have a Result. */
export function unresolvedToolCallIds(
  view: ContextStoreView,
  revision: ContextRevision,
): readonly ToolCallId[] {
  const calls: ToolCallId[] = [];
  const results = new Set<ToolCallId>();
  for (const id of revision.blockIds) {
    const block = view.getBlock(id);
    if (block?.kind === "tool-call") calls.push(block.callId);
    if (block?.kind === "tool-result") results.add(block.callId);
  }
  return calls.filter((callId) => !results.has(callId));
}

/**
 * Verifies that an Execution Branch's state describes its exact Context cursor.
 * This is deliberately checked at writes as well as at materialization time.
 */
export function validateBranchContextCoherence(
  view: ContextStoreView,
  branch: ExecutionBranch,
  revision: ContextRevision,
): void {
  if (branch.contextRevisionId !== revision.id) {
    throw new ContextInvariantError(
      "Branch cursor does not match the supplied Context Revision.",
      { branchId: branch.id, revisionId: revision.id },
    );
  }
  const unresolved = unresolvedToolCallIds(view, revision);
  const unresolvedSet = new Set(unresolved);
  const requireClosed = (): void => {
    if (unresolved.length > 0) {
      throw new ContextInvariantError(
        `Branch state '${branch.state.kind}' requires a closed Tool protocol.`,
        { branchId: branch.id, callIds: unresolved },
      );
    }
  };

  switch (branch.state.kind) {
    case "ready-for-model":
    case "model-output-committed":
    case "tool-result-committed":
    case "paused":
    case "completed":
    case "failed":
      requireClosed();
      return;
    case "tool-pending": {
      const declared = branch.state.callIds;
      const declaredSet = new Set(declared);
      if (
        declaredSet.size !== declared.length ||
        declaredSet.size !== unresolvedSet.size ||
        [...declaredSet].some((callId) => !unresolvedSet.has(callId))
      ) {
        throw new ContextInvariantError(
          "tool-pending call IDs must exactly match unresolved Context Tool Calls.",
          {
            branchId: branch.id,
            declaredCallIds: declared,
            unresolvedCallIds: unresolved,
          },
        );
      }
      return;
    }
    case "tool-running":
      if (!unresolvedSet.has(branch.state.callId)) {
        throw new ContextInvariantError(
          "tool-running must reference an unresolved Context Tool Call.",
          { branchId: branch.id, callId: branch.state.callId },
        );
      }
      return;
    case "model-streaming": {
      requireClosed();
      const call = view.getModelCall(branch.state.modelCallId);
      if (
        call === undefined ||
        call.status !== "started" ||
        call.branchId !== branch.id ||
        call.runId !== branch.runId ||
        call.inputContextRevisionId !== revision.id
      ) {
        throw new ContextInvariantError(
          "model-streaming must reference its started Model Call and exact input Context.",
          { branchId: branch.id, modelCallId: branch.state.modelCallId },
        );
      }
      return;
    }
    default:
      return branch.state satisfies never;
  }
}

/** Prevents Compaction from splitting or deleting an unresolved Tool transaction. */
export function assertCompactionPreservesToolTransactions(
  baseBlocks: readonly ContextBlock[],
  removedBlockIds: readonly string[],
  candidateBlocks: readonly ContextBlock[],
): void {
  const removed = new Set(removedBlockIds);
  const results = new Map(
    baseBlocks.flatMap((block) =>
      block.kind === "tool-result" ? ([[block.callId, block]] as const) : [],
    ),
  );
  for (const block of baseBlocks) {
    if (block.kind !== "tool-call") continue;
    const result = results.get(block.callId);
    if (result === undefined) {
      if (removed.has(block.id)) {
        throw new ToolProtocolError(
          "Compaction cannot cover an unresolved Tool Call.",
          { callId: block.callId, blockId: block.id },
        );
      }
      continue;
    }
    if (removed.has(block.id) !== removed.has(result.id)) {
      throw new ToolProtocolError(
        "Compaction must cover a closed Tool Call and Result atomically.",
        {
          callId: block.callId,
          toolCallBlockId: block.id,
          toolResultBlockId: result.id,
        },
      );
    }
  }

  const candidateIds = new Set(candidateBlocks.map((block) => block.id));
  for (const [callId, result] of results) {
    const call = baseBlocks.find(
      (block) => block.kind === "tool-call" && block.callId === callId,
    );
    if (
      call !== undefined &&
      candidateIds.has(call.id) !== candidateIds.has(result.id)
    ) {
      throw new ToolProtocolError(
        "Compaction candidate splits a closed Tool transaction.",
        { callId },
      );
    }
  }
}

/** Central invariant checker shared by every revision operation and materialization. */
export class ContextValidator {
  /** Validates intrinsic Block references, interventions, and tool protocol. */
  public validateRevision(
    view: ContextStoreView,
    revision: ContextRevision,
  ): void {
    if (new Set(revision.blockIds).size !== revision.blockIds.length) {
      throw new ContextInvariantError(
        "A Context Revision cannot contain a Block ID more than once.",
        {
          revisionId: revision.id,
        },
      );
    }
    const blocks = revision.blockIds.map((id) => {
      const block = view.getBlock(id);
      if (block === undefined) {
        throw new BlockNotFoundError(id);
      }
      return block;
    });
    this.validateToolProtocol(view, blocks, true);
    const steerIds = new Set<string>();
    const reminderIds = new Set<string>();
    for (const block of blocks) {
      if (block.kind === "steer") {
        const steer = view.getSteer(block.steerId);
        const point = view.getSafePoint(block.origin.safePointId);
        if (
          steer?.status !== "applied" ||
          steer.appliedAtSafePointId !== block.origin.safePointId ||
          point === undefined
        ) {
          throw new ContextInvariantError(
            "Steer Block does not reference an applied Steer and Safe Point.",
            {
              blockId: block.id,
            },
          );
        }
        if (steerIds.has(block.steerId)) {
          throw new ContextInvariantError(
            "A Context cannot contain a Steer more than once.",
            {
              steerId: block.steerId,
            },
          );
        }
        steerIds.add(block.steerId);
      } else if (block.kind === "reminder") {
        const reminder = view.getReminder(block.reminderId);
        if (reminder === undefined) {
          throw new ContextInvariantError(
            "Reminder Block must reference a real Reminder.",
            {
              blockId: block.id,
              reminderId: block.reminderId,
            },
          );
        }
        if (reminderIds.has(block.reminderId)) {
          throw new ContextInvariantError(
            "A Context cannot contain a Reminder more than once.",
            {
              reminderId: block.reminderId,
            },
          );
        }
        const ancestry = this.revisionAncestry(view, revision);
        const hasDelivery = view
          .listReminderDeliveriesByRun(reminder.runId)
          .some(
            (delivery) =>
              delivery.reminderId === reminder.id &&
              delivery.blockId === block.id &&
              ancestry.has(delivery.insertedRevisionId),
          );
        if (!hasDelivery) {
          throw new ContextInvariantError(
            "Reminder Block has no delivery in its Revision ancestry.",
            {
              blockId: block.id,
              reminderId: block.reminderId,
            },
          );
        }
        reminderIds.add(block.reminderId);
      }
    }
  }

  /** Ensures ordinary model calls never receive an unclosed tool protocol. */
  public validateForModel(
    view: ContextStoreView,
    revision: ContextRevision,
    allowPendingToolCalls = false,
  ): void {
    this.validateRevision(view, revision);
    const blocks = revision.blockIds.map(
      (id) => view.getBlock(id) as ContextBlock,
    );
    this.validateToolProtocol(view, blocks, allowPendingToolCalls);
  }

  /** Prevents revision transforms from deleting or reordering active authority blocks. */
  public validateTransition(
    view: ContextStoreView,
    base: ContextRevision,
    candidate: ContextRevision,
  ): void {
    this.validateRevision(view, candidate);
    const authorityIds = (revision: ContextRevision): readonly string[] =>
      revision.blockIds.filter((id) => {
        const kind = view.getBlock(id)?.kind;
        return (
          kind === "system-instruction" || kind === "developer-instruction"
        );
      });
    const before = authorityIds(base);
    const after = authorityIds(candidate);
    if (
      before.length !== after.length ||
      before.some((id, index) => after[index] !== id)
    ) {
      throw new ContextInvariantError(
        "A revision operation cannot delete, insert, or reorder system/developer instructions.",
        { baseRevisionId: base.id, candidateRevisionId: candidate.id },
      );
    }
  }

  private validateToolProtocol(
    view: ContextStoreView,
    blocks: readonly ContextBlock[],
    allowPendingToolCalls: boolean,
  ): void {
    const calls = new Map<string, number>();
    const results = new Set<string>();
    blocks.forEach((block, index) => {
      if (block.kind === "tool-call") {
        if (calls.has(block.callId)) {
          throw new ToolProtocolError(
            "A Context contains duplicate Tool Call identifiers.",
            {
              callId: block.callId,
            },
          );
        }
        calls.set(block.callId, index);
      } else if (block.kind === "tool-result") {
        const callIndex = calls.get(block.callId);
        if (callIndex === undefined || callIndex >= index) {
          throw new ToolProtocolError(
            "Tool Result must follow a known Tool Call.",
            {
              callId: block.callId,
              blockId: block.id,
            },
          );
        }
        if (results.has(block.callId)) {
          throw new ToolProtocolError(
            "A Tool Call can have at most one result in a Context.",
            {
              callId: block.callId,
            },
          );
        }
        if (view.getObservation(block.observationId) === undefined) {
          throw new ToolProtocolError(
            "Tool Result references an unknown Observation.",
            {
              callId: block.callId,
              observationId: block.observationId,
            },
          );
        }
        results.add(block.callId);
      }
    });
    if (!allowPendingToolCalls) {
      const pending = [...calls.keys()].filter(
        (callId) => !results.has(callId),
      );
      if (pending.length > 0) {
        throw new ToolProtocolError(
          "Model input contains unresolved Tool Calls.",
          { callIds: pending },
        );
      }
    }
  }

  private revisionAncestry(
    view: ContextStoreView,
    revision: ContextRevision,
  ): Set<string> {
    const result = new Set<string>([revision.id]);
    let parentId = revision.parentRevisionId;
    while (parentId !== null) {
      if (result.has(parentId)) {
        throw new ContextInvariantError(
          "Context Revision ancestry contains a cycle.",
          {
            revisionId: revision.id,
          },
        );
      }
      result.add(parentId);
      const parent = view.getRevision(parentId);
      if (parent === undefined) break;
      parentId = parent.parentRevisionId;
    }
    return result;
  }
}
