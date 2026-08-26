import type { ContextBlock } from "../model/block.js";
import type { ContextRange } from "../model/context-revision.js";
import type { ContextBlockId } from "../model/ids.js";
import type { ContextCapacityPolicy } from "./context-capacity-policy.js";
import { effectiveContextUnits } from "./context-capacity-policy.js";
import type { ContextMeasurement } from "./context-sizer.js";
import { analyzeToolProtocolBoundaries } from "./tool-protocol-boundaries.js";

export type CompactionBlockedReason =
  | "no-closed-protocol-range"
  | "protected-block-barrier"
  | "recent-window-too-large"
  | "candidate-too-small";

/** Deterministic, write-free capacity decision for one exact Block sequence. */
export type CompactionPlanResult =
  | { readonly kind: "not-needed"; readonly measurement: ContextMeasurement }
  | {
      readonly kind: "planned";
      readonly range: ContextRange;
      readonly sourceBlockIds: readonly ContextBlockId[];
      readonly estimatedCandidateUnits: number;
      readonly measurement: ContextMeasurement;
    }
  | {
      readonly kind: "blocked";
      readonly reason: CompactionBlockedReason;
      readonly measurement: ContextMeasurement;
    };

const COMPACTABLE_KINDS = new Set<ContextBlock["kind"]>([
  "user-message",
  "assistant-message",
  "tool-call",
  "tool-result",
  "historical-summary",
  "exploration-summary",
]);

/** Selects the largest eligible closed-protocol interval, preferring earlier ties. */
export function planContextCompaction(input: {
  readonly blocks: readonly ContextBlock[];
  readonly measurement: ContextMeasurement;
  readonly policy: ContextCapacityPolicy;
}): CompactionPlanResult {
  if (
    effectiveContextUnits(input.measurement.totalUnits, input.policy) <=
    input.policy.maintenanceThresholdUnits
  ) {
    return { kind: "not-needed", measurement: input.measurement };
  }
  const units = new Map(
    input.measurement.blockUnits.map((item) => [item.blockId, item.units]),
  );
  const userIndexes = input.blocks.flatMap((block, index) =>
    block.kind === "user-message" ? [index] : [],
  );
  const retainedUserIndex =
    input.policy.minRecentUserMessages === 0
      ? input.blocks.length
      : (userIndexes.at(-input.policy.minRecentUserMessages) ?? 0);
  const eligibleEnd = retainedUserIndex - 1;
  if (eligibleEnd < 0) {
    return {
      kind: "blocked",
      reason: "recent-window-too-large",
      measurement: input.measurement,
    };
  }

  const protocol = analyzeToolProtocolBoundaries(input.blocks);
  const candidates: Array<{
    readonly start: number;
    readonly end: number;
    readonly units: number;
  }> = [];
  let sawProtected = false;
  let intervalStart = 0;
  for (let index = 0; index <= eligibleEnd + 1; index += 1) {
    const block = input.blocks[index];
    const atEnd = index === eligibleEnd + 1;
    if (!atEnd && block !== undefined && COMPACTABLE_KINDS.has(block.kind)) {
      continue;
    }
    if (!atEnd) sawProtected = true;
    addClosedCandidate(
      candidates,
      intervalStart,
      index - 1,
      input.blocks,
      units,
      protocol.closedCutIndexes,
    );
    intervalStart = index + 1;
  }
  const selected = candidates.sort(
    (left, right) => right.units - left.units || left.start - right.start,
  )[0];
  if (selected === undefined) {
    return {
      kind: "blocked",
      reason: sawProtected
        ? "protected-block-barrier"
        : "no-closed-protocol-range",
      measurement: input.measurement,
    };
  }
  if (selected.units < input.policy.minimumCandidateUnits) {
    return {
      kind: "blocked",
      reason: "candidate-too-small",
      measurement: input.measurement,
    };
  }
  const selectedBlocks = input.blocks.slice(selected.start, selected.end + 1);
  const first = selectedBlocks[0];
  const last = selectedBlocks.at(-1);
  if (first === undefined || last === undefined) {
    return {
      kind: "blocked",
      reason: "no-closed-protocol-range",
      measurement: input.measurement,
    };
  }
  return {
    kind: "planned",
    range: { fromBlockId: first.id, throughBlockId: last.id },
    sourceBlockIds: selectedBlocks.map((block) => block.id),
    estimatedCandidateUnits: selected.units,
    measurement: input.measurement,
  };
}

function addClosedCandidate(
  output: Array<{ start: number; end: number; units: number }>,
  start: number,
  end: number,
  blocks: readonly ContextBlock[],
  units: ReadonlyMap<ContextBlockId, number>,
  closedCuts: ReadonlySet<number>,
): void {
  if (start > end) return;
  const closedStart = Array.from(
    { length: end - start + 1 },
    (_, offset) => start + offset,
  ).find((index) => closedCuts.has(index));
  const closedEndCut = Array.from(
    { length: end - start + 1 },
    (_, offset) => end + 1 - offset,
  ).find((index) => closedCuts.has(index));
  if (
    closedStart === undefined ||
    closedEndCut === undefined ||
    closedStart >= closedEndCut
  ) {
    return;
  }
  const closedEnd = closedEndCut - 1;
  output.push({
    start: closedStart,
    end: closedEnd,
    units: blocks
      .slice(closedStart, closedEnd + 1)
      .reduce((sum, block) => sum + (units.get(block.id) ?? 0), 0),
  });
}
