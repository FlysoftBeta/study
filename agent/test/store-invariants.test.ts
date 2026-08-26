import { describe, expect, it } from "vitest";
import {
  ContextEngine,
  ContextEngineError,
  InMemoryContextStore,
  MonotonicIdGenerator,
  StoreConflictError,
} from "../src/index.js";
import { TestClock } from "./helpers.js";

async function fixture() {
  const store = new InMemoryContextStore();
  const engine = new ContextEngine({
    store,
    idGenerator: new MonotonicIdGenerator(),
    clock: new TestClock(),
  });
  const conversation = await engine.createConversation({
    mode: "interactive",
    systemInstructions: ["immutable"],
  });
  const rootTurn = await engine.createTurn({
    conversationId: conversation.id,
    parentTurnId: null,
    userContent: "root",
  });
  const childTurn = await engine.createTurn({
    conversationId: conversation.id,
    parentTurnId: rootTurn.id,
    userContent: "child",
  });
  const first = await engine.startRun({ turnId: rootTurn.id });
  const second = await engine.startRun({ turnId: rootTurn.id });
  return { store, engine, conversation, rootTurn, childTurn, first, second };
}

async function expectRolledBack(
  store: InMemoryContextStore,
  operation: () => Promise<unknown>,
): Promise<void> {
  const before = await store.exportSnapshot();
  await expect(operation()).rejects.toBeInstanceOf(ContextEngineError);
  expect(await store.exportSnapshot()).toEqual(before);
}

describe("Store update and graph invariants", () => {
  it("rejects immutable Turn, Branch, Run, and ModelCall field changes", async () => {
    const data = await fixture();
    await expectRolledBack(data.store, () =>
      data.store.transaction(async (tx) => {
        tx.updateTurn({
          ...data.childTurn,
          parentTurnId: null,
        });
      }),
    );
    await expectRolledBack(data.store, () =>
      data.store.transaction(async (tx) => {
        tx.updateBranch({
          ...data.first.rootBranch,
          parentBranchId: data.second.rootBranch.id,
        });
      }),
    );
    await expectRolledBack(data.store, () =>
      data.store.transaction(async (tx) => {
        tx.updateRun({
          ...data.first.run,
          rootContextRevisionId: data.second.run.rootContextRevisionId,
        });
      }),
    );

    const prepared = await data.engine.prepareModelCall(
      data.first.rootBranch.id,
    );
    await expectRolledBack(data.store, () =>
      data.store.transaction(async (tx) => {
        tx.updateModelCall({
          ...prepared.modelCall,
          inputContextRevisionId: data.second.run.rootContextRevisionId,
        });
      }),
    );
  });

  it("rejects Turn and ExecutionBranch parent cycles", async () => {
    const data = await fixture();
    await expectRolledBack(data.store, () =>
      data.store.transaction(async (tx) => {
        tx.insertTurn({
          id: "cycle-turn-a",
          conversationId: data.conversation.id,
          parentTurnId: "cycle-turn-b",
          inputBlockIds: [],
          selectedRunId: null,
          createdAt: 1,
        });
        tx.insertTurn({
          id: "cycle-turn-b",
          conversationId: data.conversation.id,
          parentTurnId: "cycle-turn-a",
          inputBlockIds: [],
          selectedRunId: null,
          createdAt: 2,
        });
      }),
    );
    await expectRolledBack(data.store, () =>
      data.store.transaction(async (tx) => {
        tx.insertBranch({
          id: "cycle-branch-a",
          runId: data.second.run.id,
          contextRevisionId: data.second.rootBranch.contextRevisionId,
          state: { kind: "ready-for-model" },
          disposition: { kind: "active" },
          parentBranchId: "cycle-branch-b",
          forkReason: "manual",
          createdAt: 1,
        });
        tx.insertBranch({
          id: "cycle-branch-b",
          runId: data.second.run.id,
          contextRevisionId: data.second.rootBranch.contextRevisionId,
          state: { kind: "ready-for-model" },
          disposition: { kind: "active" },
          parentBranchId: "cycle-branch-a",
          forkReason: "manual",
          createdAt: 2,
        });
      }),
    );
  });

  it("rejects a Branch selection event whose selected Branch belongs to another Run", async () => {
    const data = await fixture();
    await expectRolledBack(data.store, () =>
      data.store.transaction(async (tx) => {
        tx.insertSelectionEvent({
          id: "invalid-selection",
          kind: "branch-selected",
          ownerId: data.first.run.id,
          selectedId: data.second.rootBranch.id,
          previousSelectedId: null,
          createdAt: 1,
        });
      }),
    );
  });

  it("uses structured conflicts for immutable update attempts", async () => {
    const data = await fixture();
    await expect(
      data.store.transaction(async (tx) => {
        tx.updateConversation({
          ...data.conversation,
          mode: "autonomous",
        });
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
  });

  it("rejects terminal Run snapshots whose selected Branch has the wrong state", async () => {
    const data = await fixture();
    await expectRolledBack(data.store, () =>
      data.store.transaction(async (tx) => {
        tx.updateRun({
          ...data.first.run,
          status: "completed",
          selectedBranchId: data.first.rootBranch.id,
          completedAt: 10,
        });
      }),
    );
    await expectRolledBack(data.store, () =>
      data.store.transaction(async (tx) => {
        tx.updateRun({
          ...data.first.run,
          status: "failed",
          selectedBranchId: data.first.rootBranch.id,
          completedAt: 10,
        });
      }),
    );
  });
});
