import type { Steer } from "../model/steer.js";

/** Deterministically orders queued Steers for a safe-point application pass. */
export class SteerQueue {
  /** Returns queued Steers in deterministic receive-time/ID order. */
  public pending(steers: readonly Steer[]): readonly Steer[] {
    return steers
      .filter((steer) => steer.status === "queued")
      .sort(
        (left, right) =>
          left.receivedAt - right.receivedAt || left.id.localeCompare(right.id),
      );
  }
}
