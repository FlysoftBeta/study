import { ContextInvariantError, EntityNotFoundError } from "../errors.js";
import type { ExecutionBranch } from "../model/execution.js";
import type { ExecutionBranchId } from "../model/ids.js";
import {
  isRevisionAncestor,
  revisionAncestry,
} from "../revision/revision-lineage.js";
import type { ContextStore, ContextStoreView } from "../store/context-store.js";
import { analyzeToolProtocolBoundaries } from "../capacity/tool-protocol-boundaries.js";
import type {
  ExecutionBranchExplanation,
  ExecutionBranchWarning,
} from "./diagnostic-types.js";

/** Aggregates every retained audit entity relevant to one Branch. */
export class BranchExplainer {
  public constructor(private readonly store: ContextStore) {}

  public async explain(
    branchId: ExecutionBranchId,
  ): Promise<ExecutionBranchExplanation> {
    return this.store.read(async (view) => {
      const branch = requireEntity(
        view.getBranch(branchId),
        "branch",
        branchId,
      );
      const run = requireEntity(view.getRun(branch.runId), "run", branch.runId);
      const turn = requireEntity(view.getTurn(run.turnId), "turn", run.turnId);
      const executionParentChain = executionChain(view, branch);
      const chainIds = new Set(executionParentChain.map((item) => item.id));
      const contextAncestry = revisionAncestry(view, branch.contextRevisionId);
      const contextLineage = [...contextAncestry].reverse().map((revision) => ({
        revisionId: revision.id,
        parentRevisionId: revision.parentRevisionId,
        operationKind: revision.operation.kind,
        createdAt: revision.createdAt,
      }));
      const modelCalls = stable(
        view
          .listModelCallsByRun(run.id)
          .filter((call) => chainIds.has(call.branchId)),
        (call) => call.startedAt,
        (call) => call.id,
      );
      const safePoints = stable(
        executionParentChain.flatMap((item) =>
          view.listSafePointsByBranch(item.id),
        ),
        (point) => point.createdAt,
        (point) => point.id,
      );
      const steers = stable(
        executionParentChain.flatMap((item) =>
          view.listSteersByBranch(item.id),
        ),
        (steer) => steer.receivedAt,
        (steer) => steer.id,
      );
      const reminders = stable(
        view.listRemindersByRun(run.id),
        (reminder) => reminder.createdAt,
        (reminder) => reminder.id,
      );
      const reminderDeliveries = stable(
        view
          .listReminderDeliveriesByRun(run.id)
          .filter((delivery) => chainIds.has(delivery.branchId)),
        (delivery) => delivery.createdAt,
        (delivery) => delivery.id,
      );
      const prefixCheckpoints = stable(
        view
          .listPrefixCheckpointsByRun(run.id)
          .filter((checkpoint) => chainIds.has(checkpoint.branchId)),
        (checkpoint) => checkpoint.createdAt,
        (checkpoint) => checkpoint.id,
      );
      const prefixSquashes = stable(
        view
          .listPrefixSquashesByRun(run.id)
          .filter(
            (record) =>
              chainIds.has(record.sourceBranchId) ||
              chainIds.has(record.resultBranchId),
          ),
        (record) => record.createdAt,
        (record) => record.id,
      );
      const explorationScopes = stable(
        view
          .listExplorationScopesByRun(run.id)
          .filter((scope) => chainIds.has(scope.ownerBranchId)),
        (scope) => scope.openedAt,
        (scope) => scope.id,
      );
      const scopeIds = new Set(explorationScopes.map((scope) => scope.id));
      const explorationClosures = stable(
        view
          .listExplorationClosuresByRun(run.id)
          .filter((closure) => scopeIds.has(closure.scopeId)),
        (closure) => closure.closedAt,
        (closure) => closure.id,
      );
      const maintenance = stable(
        view
          .listContextMaintenanceAttemptsByRun(run.id)
          .filter((attempt) => chainIds.has(attempt.branchId))
          .map((attempt) => ({
            attempt,
            completion:
              view.getContextMaintenanceCompletion(attempt.id) ?? null,
          })),
        (item) => item.attempt.createdAt,
        (item) => item.attempt.id,
      );
      const warnings = deriveWarnings(
        view,
        branch,
        modelCalls,
        explorationScopes,
        maintenance,
      );
      return {
        run,
        turnId: turn.id,
        turnSelectedRunId: turn.selectedRunId,
        branch,
        executionParentChain,
        contextLineage,
        modelCalls,
        safePoints,
        steers,
        reminders,
        reminderDeliveries,
        prefixCheckpoints,
        prefixSquashes,
        explorationScopes,
        explorationClosures,
        maintenance,
        selected: {
          runSelectedBranchId: run.selectedBranchId,
          branchSelected: run.selectedBranchId === branch.id,
          turnSelectedRun: turn.selectedRunId === run.id,
        },
        warnings,
      };
    });
  }
}

function executionChain(
  view: ContextStoreView,
  target: ExecutionBranch,
): readonly ExecutionBranch[] {
  const reversed: ExecutionBranch[] = [];
  const visited = new Set<ExecutionBranchId>();
  let cursor: ExecutionBranch | null = target;
  while (cursor !== null) {
    if (visited.has(cursor.id)) {
      throw new ContextInvariantError(
        "Execution Branch parent cycle detected.",
        {
          branchId: cursor.id,
        },
      );
    }
    visited.add(cursor.id);
    reversed.push(cursor);
    if (cursor.parentBranchId === null) break;
    const parent = view.getBranch(cursor.parentBranchId);
    if (parent === undefined) {
      throw new ContextInvariantError("Execution Branch parent is missing.", {
        branchId: cursor.id,
        parentBranchId: cursor.parentBranchId,
      });
    }
    cursor = parent;
  }
  return reversed.reverse();
}

function deriveWarnings(
  view: ContextStoreView,
  branch: ExecutionBranch,
  modelCalls: ExecutionBranchExplanation["modelCalls"],
  scopes: ExecutionBranchExplanation["explorationScopes"],
  maintenance: ExecutionBranchExplanation["maintenance"],
): readonly ExecutionBranchWarning[] {
  const warnings: ExecutionBranchWarning[] = [];
  const revision = requireEntity(
    view.getRevision(branch.contextRevisionId),
    "revision",
    branch.contextRevisionId,
  );
  const blocks = revision.blockIds.map((id) =>
    requireEntity(view.getBlock(id), "block", id),
  );
  const pending = analyzeToolProtocolBoundaries(blocks).pendingToolCallIds;
  const stableState =
    branch.state.kind === "ready-for-model" ||
    branch.state.kind === "model-output-committed" ||
    branch.state.kind === "tool-result-committed" ||
    branch.state.kind === "paused" ||
    branch.state.kind === "completed" ||
    branch.state.kind === "failed";
  if (stableState && pending.length > 0) {
    warnings.push({
      code: "STATE_PROTOCOL_MISMATCH",
      message: `State ${branch.state.kind} claims stability with ${pending.length} pending Tool Call(s).`,
    });
  }
  if (branch.state.kind === "model-streaming") {
    const modelCallId = branch.state.modelCallId;
    if (
      !modelCalls.some(
        (call) =>
          call.id === modelCallId &&
          call.status === "started" &&
          call.inputContextRevisionId === branch.contextRevisionId,
      )
    ) {
      warnings.push({
        code: "STREAMING_CALL_MISMATCH",
        message:
          "model-streaming does not match a started ModelCall on this cursor.",
      });
    }
  }
  const startedCalls = modelCalls.filter(
    (call) => call.branchId === branch.id && call.status === "started",
  );
  if (branch.state.kind !== "model-streaming" && startedCalls.length > 0) {
    warnings.push({
      code: "STARTED_CALL_STATE_MISMATCH",
      message: `${startedCalls.length} started ModelCall(s) exist while Branch state is ${branch.state.kind}.`,
    });
  }
  if (startedCalls.length > 1) {
    warnings.push({
      code: "MULTIPLE_STARTED_MODEL_CALLS",
      message: `Branch has ${startedCalls.length} concurrent started ModelCalls.`,
    });
  }
  if (
    branch.disposition.kind === "superseded-by-squash" &&
    branch.state.kind !== "completed" &&
    branch.state.kind !== "failed"
  ) {
    warnings.push({
      code: "SUPERSEDED_EXECUTABLE_STATE",
      message: `Superseded Branch retains execution state ${branch.state.kind}; disposition must remain the execution gate.`,
    });
  }
  for (const scope of scopes) {
    if (
      view.getExplorationClosureByScope(scope.id) === undefined &&
      !isRevisionAncestor(
        view,
        requireEntity(
          view.getPrefixCheckpoint(scope.checkpointId),
          "prefix checkpoint",
          scope.checkpointId,
        ).contextRevisionId,
        branch.contextRevisionId,
      )
    ) {
      warnings.push({
        code: "ACTIVE_SCOPE_PREFIX_OUTSIDE_LINEAGE",
        message: `Active Scope ${scope.id} Prefix is outside the current Context lineage.`,
      });
    }
  }
  for (const item of maintenance) {
    if (item.completion === null) {
      warnings.push({
        code: "MAINTENANCE_ATTEMPT_INCOMPLETE",
        message: `Maintenance Attempt ${item.attempt.id} has no Completion.`,
      });
    }
  }
  const lineageIds = new Set(
    revisionAncestry(view, branch.contextRevisionId).map((item) => item.id),
  );
  for (const call of modelCalls.filter((item) => item.branchId === branch.id)) {
    if (!lineageIds.has(call.inputContextRevisionId)) {
      warnings.push({
        code: "MODEL_INPUT_OUTSIDE_LINEAGE",
        message: `ModelCall ${call.id} input is outside this Branch Context lineage.`,
      });
    }
  }
  return warnings.sort(
    (left, right) =>
      left.code.localeCompare(right.code) ||
      left.message.localeCompare(right.message),
  );
}

function stable<T>(
  values: readonly T[],
  time: (value: T) => number,
  id: (value: T) => string,
): readonly T[] {
  return [...values].sort(
    (left, right) =>
      time(left) - time(right) || id(left).localeCompare(id(right)),
  );
}

function requireEntity<T>(value: T | undefined, entity: string, id: string): T {
  if (value === undefined) throw new EntityNotFoundError(entity, id);
  return value;
}
