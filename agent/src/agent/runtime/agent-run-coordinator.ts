import type { ExecutionBranchId } from "../../context/model/ids.js";

/**
 * Prevents two Runtime drivers in this process from owning the same Branch loop.
 * Unlike Context Engine's per-operation coordinator, this lease intentionally spans
 * Provider and Tool waits. It does not block direct queueSteer calls, which continue
 * to enter through ContextEngine and are applied at its durable safe points.
 */
export class AgentRunCoordinator {
  private readonly running = new Set<ExecutionBranchId>();

  /** Returns a release callback, or undefined when another loop already owns the Branch. */
  public tryAcquire(branchId: ExecutionBranchId): (() => void) | undefined {
    if (this.running.has(branchId)) return undefined;
    this.running.add(branchId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.running.delete(branchId);
    };
  }
}
