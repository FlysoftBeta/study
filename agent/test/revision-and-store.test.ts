import { describe, expect, it } from "vitest";
import {
  AnchorResolutionError,
  ContextEditor,
  ContextInvariantError,
  InMemoryContextStore,
  InvalidContextRangeError,
  MonotonicIdGenerator,
  canonicalJson,
  requestFingerprint,
  transition,
} from "../src/index.js";
import { InvalidRunStateTransitionError } from "../src/context/errors.js";
import { TestClock } from "./helpers.js";

describe("revision primitives and stores", () => {
  it("resolves all stable anchor forms and rejects missing anchors", async () => {
    const store = new InMemoryContextStore();
    const editor = new ContextEditor(
      store,
      new MonotonicIdGenerator(),
      new TestClock(),
    );
    const initial = await editor.createInitial({
      blocks: [
        {
          kind: "system-instruction",
          content: "s",
          origin: { kind: "configuration", revision: "1" },
        },
        {
          kind: "user-message",
          content: "u",
          origin: { kind: "external-input", source: "test" },
        },
      ],
    });
    const systemId = initial.blockIds[0];
    const userId = initial.blockIds[1];
    if (systemId === undefined || userId === undefined)
      throw new Error("expected initial Blocks");
    const state = (content: string) => ({
      kind: "current-state" as const,
      source: "test",
      sourceRevision: "1",
      content,
      origin: { kind: "state-provider" as const },
    });
    const head = await editor.insert({
      baseRevisionId: initial.id,
      anchor: { kind: "head" },
      blocks: [state("h")],
    });
    expect(head.blockIds[1]).toBe(systemId);
    const tail = await editor.insert({
      baseRevisionId: initial.id,
      anchor: { kind: "tail" },
      blocks: [state("t")],
    });
    expect(tail.blockIds.at(-2)).toBe(userId);
    const before = await editor.insert({
      baseRevisionId: initial.id,
      anchor: { kind: "before", blockId: userId },
      blocks: [state("b")],
    });
    expect(before.blockIds.indexOf(userId)).toBe(2);
    const after = await editor.insert({
      baseRevisionId: initial.id,
      anchor: { kind: "after", blockId: systemId },
      blocks: [state("a")],
    });
    expect(after.blockIds.indexOf(systemId) + 1).toBe(
      after.blockIds.indexOf(userId) - 1,
    );
    const slotSystem = await editor.insert({
      baseRevisionId: initial.id,
      anchor: { kind: "slot", name: "after-system-instructions" },
      blocks: [state("ss")],
    });
    expect(slotSystem.blockIds.indexOf(systemId) + 1).toBe(
      slotSystem.blockIds.indexOf(userId) - 1,
    );
    const slotUser = await editor.insert({
      baseRevisionId: initial.id,
      anchor: { kind: "slot", name: "before-current-user-input" },
      blocks: [state("su")],
    });
    expect(slotUser.blockIds.indexOf(userId)).toBe(2);
    await expect(
      editor.insert({
        baseRevisionId: initial.id,
        anchor: { kind: "before", blockId: "missing" },
        blocks: [state("x")],
      }),
    ).rejects.toBeInstanceOf(AnchorResolutionError);
    await expect(
      editor.replace({
        baseRevisionId: initial.id,
        range: { fromBlockId: userId, throughBlockId: systemId },
        blocks: [state("x")],
      }),
    ).rejects.toBeInstanceOf(InvalidContextRangeError);
  });

  it("canonicalizes object key order and isolates failed transactions", async () => {
    expect(canonicalJson({ b: 2, a: { d: 4, c: 3 } })).toBe(
      canonicalJson({ a: { c: 3, d: 4 }, b: 2 }),
    );
    expect(
      requestFingerprint({
        toolName: "x",
        arguments: { b: 2, a: 1 },
        toolRevision: "1",
      }),
    ).toBe(
      requestFingerprint({
        toolName: "x",
        arguments: { a: 1, b: 2 },
        toolRevision: "1",
      }),
    );

    const store = new InMemoryContextStore();
    await expect(
      store.transaction(async (tx) => {
        tx.insertConversation({
          id: "broken",
          mode: "interactive",
          rootTurnId: null,
          initialContextRevisionId: "missing",
          createdAt: 1,
        });
        return undefined;
      }),
    ).rejects.toBeInstanceOf(ContextInvariantError);
    expect(await store.read(async (view) => view.listConversations())).toEqual(
      [],
    );
  });

  it("accepts legal state transitions and rejects unsafe ones", () => {
    expect(
      transition(
        { kind: "ready-for-model" },
        { kind: "model-started", modelCallId: "m" },
      ),
    ).toEqual({
      kind: "model-streaming",
      modelCallId: "m",
    });
    expect(() =>
      transition(
        { kind: "model-streaming", modelCallId: "m" },
        { kind: "tool-started", callId: "c" },
      ),
    ).toThrow(InvalidRunStateTransitionError);
    expect(
      transition(
        { kind: "model-output-committed", modelCallId: "m" },
        { kind: "steer-applied", steerId: "s" },
      ),
    ).toEqual({ kind: "ready-for-model" });
    expect(
      transition(
        { kind: "tool-result-committed", callId: "c" },
        { kind: "steer-applied", steerId: "s" },
      ),
    ).toEqual({ kind: "ready-for-model" });
  });
});
