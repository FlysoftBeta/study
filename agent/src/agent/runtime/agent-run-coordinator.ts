import type { ExecutionBranchId } from "../../context/model/ids.js";

/**
 * Prevents two Runtime drivers in this process from owning the same Branch loop.
 * Unlike Context Engine's per-operation coordinator, this lease intentionally spans
 * Provider and Tool waits. It does not block direct queueSteer calls, which continue
 * to enter through ContextEngine and are applied at its durable safe points.
 */
export class AgentRunCoordinator {
  private readonly running = new Set<ExecutionBranchId>();

  /** Returns a transferable lease, or undefined when another loop owns the Branch. */
  public tryAcquire(branchId: ExecutionBranchId): AgentRunLease | undefined {
    if (this.running.has(branchId)) return undefined;
    this.running.add(branchId);
    let released = false;
    let currentBranchId = branchId;
    return {
      tryTransfer: (toBranchId) => {
        if (released || this.running.has(toBranchId)) return false;
        this.running.delete(currentBranchId);
        this.running.add(toBranchId);
        currentBranchId = toBranchId;
        return true;
      },
      release: () => {
        if (released) return;
        released = true;
        this.running.delete(currentBranchId);
      },
    };
  }
}

/** One Runtime driver's atomically transferable in-process Branch ownership. */
export interface AgentRunLease {
  tryTransfer(toBranchId: ExecutionBranchId): boolean;
  release(): void;
}
