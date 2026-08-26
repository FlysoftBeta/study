/** Durable idempotency ledger operation names. */
export type ContextOperationRequestKind =
  | "prefix-squash"
  | "exploration-open"
  | "exploration-close"
  | "exploration-control"
  | "context-maintenance-begin";

/** Append-only binding from a caller request ID to one exact operation result. */
export interface ContextOperationRequest {
  readonly requestId: string;
  readonly operationKind: ContextOperationRequestKind;
  readonly inputFingerprint: string;
  readonly resultEntityId: string;
  readonly createdAt: number;
}
