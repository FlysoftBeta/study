import { InvalidContextCapacityPolicyError } from "../errors.js";

/** Capacity limits are integer estimator units, not claims of exact tokens. */
export interface ContextCapacityPolicy {
  readonly maxInputUnits: number;
  readonly maintenanceThresholdUnits: number;
  readonly targetAfterCompactionUnits: number;
  readonly reservedOutputUnits: number;
  readonly reservedInterventionUnits: number;
  readonly minRecentUserMessages: number;
  readonly minimumCandidateUnits: number;
  readonly maxCompactionPassesPerRunBranchInvocation: number;
}

/** Returns an isolated policy after validating every numeric relationship. */
export function validateContextCapacityPolicy(
  policy: ContextCapacityPolicy,
): ContextCapacityPolicy {
  for (const [name, value] of Object.entries(policy)) {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
      throw new InvalidContextCapacityPolicyError(
        `${name} must be a finite non-negative integer.`,
        { name, value },
      );
    }
  }
  if (policy.maxInputUnits <= 0) {
    throw new InvalidContextCapacityPolicyError(
      "maxInputUnits must be greater than zero.",
    );
  }
  if (!(
    policy.targetAfterCompactionUnits < policy.maintenanceThresholdUnits &&
    policy.maintenanceThresholdUnits < policy.maxInputUnits
  )) {
    throw new InvalidContextCapacityPolicyError(
      "targetAfterCompactionUnits must be below maintenanceThresholdUnits, which must be below maxInputUnits.",
    );
  }
  if (
    policy.reservedOutputUnits + policy.reservedInterventionUnits >=
    policy.maxInputUnits
  ) {
    throw new InvalidContextCapacityPolicyError(
      "Output and intervention reserves must sum to less than maxInputUnits.",
    );
  }
  return structuredClone(policy);
}

/** Adds configured output/intervention reserves to measured provider input. */
export function effectiveContextUnits(
  measuredUnits: number,
  policy: ContextCapacityPolicy,
): number {
  return (
    measuredUnits +
    policy.reservedOutputUnits +
    policy.reservedInterventionUnits
  );
}
