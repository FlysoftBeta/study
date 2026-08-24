import type { ExecutionBranchId } from "../model/ids.js";

/** Serializes multi-transaction operations that target the same Branch. */
export interface BranchOperationCoordinator {
  runExclusive<T>(
    branchId: ExecutionBranchId,
    operation: () => Promise<T>,
  ): Promise<T>;
}

/** Lightweight single-process coordinator implemented with per-Branch Promise tails. */
export class PromiseTailBranchOperationCoordinator implements BranchOperationCoordinator {
  private readonly tails = new Map<ExecutionBranchId, Promise<void>>();

  public async runExclusive<T>(
    branchId: ExecutionBranchId,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.tails.get(branchId) ?? Promise.resolve();
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => hold);
    this.tails.set(branchId, tail);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.tails.get(branchId) === tail) {
        this.tails.delete(branchId);
      }
    }
  }
}
