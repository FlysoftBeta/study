import { randomUUID } from "node:crypto";

/** Opaque Conversation identity. */
export type ConversationId = string;
/** Opaque Turn identity. */
export type TurnId = string;
/** Opaque Run identity. */
export type RunId = string;
/** Opaque Execution Branch identity. */
export type ExecutionBranchId = string;
/** Opaque Model Call identity. */
export type ModelCallId = string;
/** Opaque Context Revision identity. */
export type ContextRevisionId = string;
/** Opaque Context Block identity. */
export type ContextBlockId = string;
/** Provider protocol Tool Call identity. */
export type ToolCallId = string;
/** Opaque Tool Observation identity. */
export type ObservationId = string;
/** Opaque Reminder identity. */
export type ReminderId = string;
/** Opaque Steer identity. */
export type SteerId = string;
/** Opaque Safe Point identity. */
export type SafePointId = string;
/** Opaque Reminder Delivery identity. */
export type ReminderDeliveryId = string;
/** Opaque selection audit identity. */
export type AuditEventId = string;
/** Opaque immutable Prefix Checkpoint identity. */
export type PrefixCheckpointId = string & {
  readonly __prefixCheckpointId: unique symbol;
};
/** Opaque immutable Prefix Squash audit identity. */
export type PrefixSquashId = string & {
  readonly __prefixSquashId: unique symbol;
};
/** Opaque immutable Exploration Scope identity. */
export type ExplorationScopeId = string & {
  readonly __explorationScopeId: unique symbol;
};
/** Opaque immutable Exploration Closure identity. */
export type ExplorationClosureId = string & {
  readonly __explorationClosureId: unique symbol;
};
/** Opaque Context Maintenance Attempt identity. */
export type ContextMaintenanceAttemptId = string & {
  readonly __contextMaintenanceAttemptId: unique symbol;
};

/** Supplies stable, opaque identifiers without coupling domain code to UUIDs. */
export interface IdGenerator {
  /** Returns one new opaque ID, using prefix only for diagnostics. */
  next(prefix: string): string;
}

/** Production identifier generator backed by random UUIDs. */
export class UuidIdGenerator implements IdGenerator {
  public next(prefix: string): string {
    return `${prefix}_${randomUUID()}`;
  }
}

/** Deterministic identifier generator useful for examples and tests. */
export class MonotonicIdGenerator implements IdGenerator {
  private value = 0;

  public next(prefix: string): string {
    this.value += 1;
    return `${prefix}_${this.value}`;
  }
}

/** Provides time to the domain while keeping tests independent of wall-clock time. */
export interface Clock {
  /** Returns Unix epoch milliseconds. */
  now(): number;
}

/** Production clock using Unix epoch milliseconds. */
export class SystemClock implements Clock {
  public now(): number {
    return Date.now();
  }
}

/** Exhaustiveness guard for discriminated unions. */
export function assertNever(value: never): never {
  throw new TypeError(`Unhandled discriminated union member: ${String(value)}`);
}
