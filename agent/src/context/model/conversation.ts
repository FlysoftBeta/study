import type {
  ContextBlockId,
  ContextRevisionId,
  ConversationId,
  RunId,
  TurnId,
} from "./ids.js";

/** Physical container for the user-visible turn tree and its initial instructions. */
export interface Conversation {
  readonly id: ConversationId;
  readonly mode: "interactive" | "autonomous";
  readonly rootTurnId: TurnId | null;
  readonly initialContextRevisionId: ContextRevisionId;
  readonly createdAt: number;
}

/** A user-semantic node; execution details intentionally live outside this tree. */
export interface Turn {
  readonly id: TurnId;
  readonly conversationId: ConversationId;
  readonly parentTurnId: TurnId | null;
  readonly inputBlockIds: readonly ContextBlockId[];
  readonly selectedRunId: RunId | null;
  readonly createdAt: number;
}
