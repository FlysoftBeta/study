import type { ExecutionBranchExplanation } from "./diagnostic-types.js";

/** Stable, content-free multiline rendering suitable for logs and snapshots. */
export function renderBranchExplanationText(
  explanation: ExecutionBranchExplanation,
): string {
  const lines = [
    `Branch ${explanation.branch.id}`,
    `Run ${explanation.run.id} turn=${explanation.turnId} status=${explanation.run.status}`,
    `State ${explanation.branch.state.kind} disposition=${explanation.branch.disposition.kind}`,
    `Current revision ${explanation.branch.contextRevisionId}`,
    `Selected branch=${String(explanation.selected.branchSelected)} run=${String(
      explanation.selected.turnSelectedRun,
    )}`,
    `Execution chain (${explanation.executionParentChain.length}): ${explanation.executionParentChain
      .map((branch) => branch.id)
      .join(" -> ")}`,
    `Context lineage (${explanation.contextLineage.length}): ${explanation.contextLineage
      .map((revision) => `${revision.revisionId}[${revision.operationKind}]`)
      .join(" -> ")}`,
    `Model calls (${explanation.modelCalls.length}):`,
    ...explanation.modelCalls.map(
      (call) =>
        `  ${call.id} ${call.status} input=${call.inputContextRevisionId} output=${call.outputContextRevisionId ?? "-"}`,
    ),
    `Safe points=${explanation.safePoints.length} steers=${explanation.steers.length}`,
    `Reminders=${explanation.reminders.length} deliveries=${explanation.reminderDeliveries.length}`,
    `Prefix checkpoints=${explanation.prefixCheckpoints.length} squashes=${explanation.prefixSquashes.length}`,
    `Exploration scopes=${explanation.explorationScopes.length} closures=${explanation.explorationClosures.length}`,
    `Maintenance attempts=${explanation.maintenance.length} completed=${explanation.maintenance.filter((item) => item.completion !== null).length}`,
    `Warnings (${explanation.warnings.length}):`,
    ...(explanation.warnings.length === 0
      ? ["  none"]
      : explanation.warnings.map(
          (warning) => `  ${warning.code}: ${warning.message}`,
        )),
  ];
  return `${lines.join("\n")}\n`;
}
