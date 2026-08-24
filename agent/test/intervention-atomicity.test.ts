import { describe, expect, it } from "vitest";
import {
  ContextEngine,
  InMemoryContextStore,
  MonotonicIdGenerator,
  type ContextStoreSnapshot,
} from "../src/index.js";
import { startedRoot, TestClock } from "./helpers.js";

class FailingInMemoryContextStore extends InMemoryContextStore {
  private persistCallCount = 0;
  private failingPersistCall: number | null = null;

  public failOnPersistOffset(offset: number): void {
    this.failingPersistCall = this.persistCallCount + offset;
  }

  protected override async persistBeforeCommit(
    snapshot: ContextStoreSnapshot,
  ): Promise<void> {
    void snapshot;
    this.persistCallCount += 1;
    if (this.persistCallCount === this.failingPersistCall) {
      this.failingPersistCall = null;
      throw new Error("injected persistBeforeCommit failure");
    }
  }
}

function fixture(): {
  readonly store: FailingInMemoryContextStore;
  readonly engine: ContextEngine;
} {
  const store = new FailingInMemoryContextStore();
  return {
    store,
    engine: new ContextEngine({
      store,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    }),
  };
}

describe("atomic intervention delivery and Branch cursor advancement", () => {
  it("rolls back a Steer when intervention transaction persistence fails and retries once", async () => {
    const { engine, store } = fixture();
    const root = await startedRoot(engine);
    const steer = await engine.queueSteer({
      runId: root.runId,
      branchId: root.branchId,
      content: "Preserve the user correction.",
    });
    const cursorBefore = (await engine.getBranch(root.branchId))
      .contextRevisionId;

    // prepare first persists its Safe Point; the second commit is Steer+cursor.
    store.failOnPersistOffset(2);
    await expect(engine.prepareModelCall(root.branchId)).rejects.toThrow(
      "injected persistBeforeCommit failure",
    );

    expect(await engine.getSteer(steer.id)).toMatchObject({
      status: "queued",
      appliedAt: null,
      appliedAtSafePointId: null,
    });
    expect((await engine.getBranch(root.branchId)).contextRevisionId).toBe(
      cursorBefore,
    );
    expect(
      (await store.exportSnapshot()).blocks.filter(
        (block) => block.kind === "steer" && block.steerId === steer.id,
      ),
    ).toHaveLength(0);

    const retried = await engine.prepareModelCall(root.branchId);
    expect(
      retried.input.filter(
        (message) =>
          "content" in message &&
          typeof message.content === "string" &&
          message.content.includes("Preserve the user correction."),
      ),
    ).toHaveLength(1);
    const snapshot = await store.exportSnapshot();
    expect(
      snapshot.blocks.filter(
        (block) => block.kind === "steer" && block.steerId === steer.id,
      ),
    ).toHaveLength(1);
  });

  it("rolls back Reminder state, delivery, Revision, and cursor on persistence failure", async () => {
    const { engine, store } = fixture();
    const root = await startedRoot(engine);
    const reminder = await engine.scheduleReminder({
      runId: root.runId,
      content: "Deliver this exactly once.",
      authority: "system",
      trigger: { kind: "before-next-model-call" },
      placement: { kind: "slot", name: "after-system-instructions" },
      lifetime: { kind: "one-model-call" },
    });
    const cursorBefore = (await engine.getBranch(root.branchId))
      .contextRevisionId;

    // prepare first persists its Safe Point; the second commit is delivery+cursor.
    store.failOnPersistOffset(2);
    await expect(engine.prepareModelCall(root.branchId)).rejects.toThrow(
      "injected persistBeforeCommit failure",
    );

    expect(await engine.getReminder(reminder.id)).toMatchObject({
      status: "scheduled",
      deliveryCount: 0,
    });
    expect((await engine.getBranch(root.branchId)).contextRevisionId).toBe(
      cursorBefore,
    );
    const failedSnapshot = await store.exportSnapshot();
    expect(
      failedSnapshot.reminderDeliveries.filter(
        (delivery) => delivery.reminderId === reminder.id,
      ),
    ).toHaveLength(0);
    expect(
      failedSnapshot.blocks.filter(
        (block) =>
          block.kind === "reminder" && block.reminderId === reminder.id,
      ),
    ).toHaveLength(0);

    const retried = await engine.prepareModelCall(root.branchId);
    expect(retried.deliveredReminderIds).toEqual([reminder.id]);
    expect(
      retried.input.filter(
        (message) =>
          "content" in message &&
          message.content === "Deliver this exactly once.",
      ),
    ).toHaveLength(1);
    const snapshot = await store.exportSnapshot();
    expect(
      snapshot.reminderDeliveries.filter(
        (delivery) => delivery.reminderId === reminder.id,
      ),
    ).toHaveLength(1);
  });
});
