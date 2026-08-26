import {
  mkdtemp,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ContextEngine,
  InMemoryContextStore,
  JsonContextStore,
  MonotonicIdGenerator,
  ScriptedModelProvider,
} from "../src/index.js";
import { startedRoot, TestClock } from "./helpers.js";

const temporaryDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true })),
  );
});

describe("JsonContextStore", () => {
  it("explicitly migrates schemaVersion 1 snapshots to version 5", async () => {
    const directory = await mkdtemp(join(tmpdir(), "context-migration-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const sourceStore = new InMemoryContextStore();
    const sourceEngine = new ContextEngine({
      store: sourceStore,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(sourceEngine);
    const prepared = await sourceEngine.prepareModelCall(root.branchId);
    await sourceEngine.cancelRun({
      runId: root.runId,
      reason: "not representable in v1",
    });
    const current = await sourceStore.exportSnapshot();
    const legacyRuns = current.runs.map((run) => {
      const { cancellationReason, ...legacyRun } = run;
      void cancellationReason;
      return legacyRun;
    });
    const legacyModelCalls = current.modelCalls.map((call) => {
      const { cancellationReason, ...legacyCall } = call;
      void cancellationReason;
      return legacyCall;
    });
    await writeFile(
      file,
      JSON.stringify({
        ...current,
        schemaVersion: 1,
        runs: legacyRuns,
        modelCalls: legacyModelCalls,
      }),
      "utf8",
    );
    const migratedStore = await JsonContextStore.open(file);
    const engine = new ContextEngine({
      store: migratedStore,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const migrated = await engine.getRunGraph(root.runId);
    expect(migrated.run.cancellationReason).toContain("schemaVersion 1");
    expect(
      migrated.modelCalls.find((call) => call.id === prepared.modelCall.id)
        ?.cancellationReason,
    ).toContain("schemaVersion 1");
    await migratedStore.transaction(async () => undefined);

    const saved = JSON.parse(await readFile(file, "utf8")) as {
      readonly schemaVersion?: unknown;
    };
    expect(saved.schemaVersion).toBe(5);
  });

  it("explicitly migrates schemaVersion 2 Branches and empty Prefix Squash collections", async () => {
    const directory = await mkdtemp(join(tmpdir(), "context-migration-v2-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const sourceStore = new InMemoryContextStore();
    const sourceEngine = new ContextEngine({
      store: sourceStore,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(sourceEngine);
    const current = await sourceStore.exportSnapshot();
    const { prefixCheckpoints, prefixSquashes, ...withoutPrefixSquash } =
      current;
    void prefixCheckpoints;
    void prefixSquashes;
    const legacyBranches = current.branches.map((branch) => {
      const { disposition, ...legacy } = branch;
      void disposition;
      return legacy;
    });
    await writeFile(
      file,
      JSON.stringify({
        ...withoutPrefixSquash,
        schemaVersion: 2,
        branches: legacyBranches,
      }),
      "utf8",
    );

    const migrated = await JsonContextStore.open(file);
    expect(await migrated.exportSnapshot()).toMatchObject({
      schemaVersion: 5,
      prefixCheckpoints: [],
      prefixSquashes: [],
      explorationScopes: [],
      explorationClosures: [],
      operationRequests: [],
      contextMaintenanceAttempts: [],
      contextMaintenanceCompletions: [],
      branches: [
        expect.objectContaining({
          id: root.branchId,
          disposition: { kind: "active" },
        }),
      ],
    });
  });

  it("migrates schemaVersion 4 without inventing legacy Tool effect proof", async () => {
    const directory = await mkdtemp(join(tmpdir(), "context-migration-v4-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const sourceStore = new InMemoryContextStore();
    const sourceEngine = new ContextEngine({
      store: sourceStore,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const root = await startedRoot(sourceEngine);
    const prepared = await sourceEngine.prepareModelCall(root.branchId);
    await sourceEngine.commitModelOutput({
      modelCallId: prepared.modelCall.id,
      output: {
        toolCalls: [
          {
            id: "legacy-effect-call",
            name: "legacy-tool",
            arguments: {},
            toolRevision: "1",
          },
        ],
      },
    });
    const observation = await sourceEngine.recordToolObservation({
      toolName: "legacy-tool",
      arguments: {},
      toolRevision: "1",
      content: "legacy result",
      resultKind: "success",
      provenance: {
        kind: "executed",
        toolName: "legacy-tool",
        toolRevision: "1",
        executionId: "legacy-execution",
      },
    });
    await sourceEngine.commitToolObservation({
      branchId: root.branchId,
      callId: "legacy-effect-call",
      observationId: observation.id,
    });
    await writeFile(
      file,
      JSON.stringify({
        ...(await sourceStore.exportSnapshot()),
        schemaVersion: 4,
      }),
      "utf8",
    );

    const migrated = await JsonContextStore.open(file);
    const snapshot = await migrated.exportSnapshot();
    expect(snapshot.schemaVersion).toBe(5);
    expect(snapshot.observations[0]?.provenance).toEqual({
      kind: "executed",
      toolName: "legacy-tool",
      toolRevision: "1",
      executionId: "legacy-execution",
    });
    await migrated.transaction(async () => undefined);
    expect(
      (JSON.parse(await readFile(file, "utf8")) as { schemaVersion: number })
        .schemaVersion,
    ).toBe(5);
  });

  it("keeps the last complete snapshot when a later atomic write fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "context-engine-failure-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const store = await JsonContextStore.open(file);
    const engine = new ContextEngine({
      store,
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const conversation = await engine.createConversation({
      mode: "interactive",
      systemInstructions: ["last good snapshot"],
    });

    const savedDirectory = `${directory}-saved`;
    await rename(directory, savedDirectory);
    await writeFile(directory, "blocks mkdir", "utf8");
    await expect(
      engine.createTurn({
        conversationId: conversation.id,
        parentTurnId: null,
        userContent: "must roll back",
      }),
    ).rejects.toBeDefined();
    await unlink(directory);
    await rename(savedDirectory, directory);

    expect(await engine.getConversation(conversation.id)).toMatchObject({
      rootTurnId: null,
    });
    const reopened = new ContextEngine({
      store: await JsonContextStore.open(file),
    });
    expect(await reopened.getConversation(conversation.id)).toMatchObject({
      rootTurnId: null,
    });
  });

  it("round-trips every runtime entity and selected cursor", async () => {
    const directory = await mkdtemp(join(tmpdir(), "context-engine-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const firstStore = await JsonContextStore.open(file);
    const engine = new ContextEngine({
      store: firstStore,
      provider: new ScriptedModelProvider(),
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const conversation = await engine.createConversation({
      mode: "autonomous",
      systemInstructions: ["Persist state."],
    });
    const turn = await engine.createTurn({
      conversationId: conversation.id,
      parentTurnId: null,
      userContent: "work",
    });
    const { run, rootBranch } = await engine.startRun({ turnId: turn.id });
    const reminder = await engine.scheduleReminder({
      runId: run.id,
      content: "persist reminder",
      authority: "system",
      trigger: { kind: "before-next-model-call" },
      placement: { kind: "tail" },
      lifetime: { kind: "one-model-call" },
    });
    const call = await engine.prepareModelCall(rootBranch.id);
    const steer = await engine.queueSteer({
      runId: run.id,
      branchId: rootBranch.id,
      content: "persist steer",
    });
    const committed = await engine.commitModelOutput({
      modelCallId: call.modelCall.id,
      output: {
        toolCalls: [
          { id: "persist-call", name: "p", arguments: {}, toolRevision: "1" },
        ],
      },
    });
    const finalRevisionId = committed.branch.contextRevisionId;
    const revision = await engine.getContextRevision(finalRevisionId);
    const result = await Promise.all(
      revision.blockIds.map((id) => engine.getBlock(id)),
    );
    const resultBlock = result.find((block) => block.kind === "tool-result");
    expect(resultBlock?.kind).toBe("tool-result");
    await engine.selectExecutionBranch({
      runId: run.id,
      branchId: rootBranch.id,
    });
    await engine.selectRun({ turnId: turn.id, runId: run.id });

    const reopened = new ContextEngine({
      store: await JsonContextStore.open(file),
    });
    expect(await reopened.getConversation(conversation.id)).toMatchObject({
      id: conversation.id,
    });
    expect(await reopened.getTurn(turn.id)).toMatchObject({
      selectedRunId: run.id,
    });
    expect((await reopened.getRunGraph(run.id)).run.selectedBranchId).toBe(
      rootBranch.id,
    );
    expect((await reopened.getBranch(rootBranch.id)).contextRevisionId).toBe(
      finalRevisionId,
    );
    expect(await reopened.getReminder(reminder.id)).toMatchObject({
      status: "expired",
      deliveryCount: 1,
    });
    expect(await reopened.getSteer(steer.id)).toMatchObject({
      status: "applied",
    });
    if (resultBlock?.kind !== "tool-result") throw new Error("unreachable");
    expect(
      (await reopened.getObservation(resultBlock.observationId)).resultKind,
    ).toBe("cancelled");
  });

  it("retains Model Call and Run cancellation reasons after reopen", async () => {
    const directory = await mkdtemp(join(tmpdir(), "context-cancellation-"));
    temporaryDirectories.push(directory);
    const file = join(directory, "context.json");
    const engine = new ContextEngine({
      store: await JsonContextStore.open(file),
      idGenerator: new MonotonicIdGenerator(),
      clock: new TestClock(),
    });
    const conversation = await engine.createConversation({
      mode: "interactive",
      systemInstructions: ["Persist cancellations."],
    });
    const turn = await engine.createTurn({
      conversationId: conversation.id,
      parentTurnId: null,
      userContent: "start",
    });
    const { run, rootBranch } = await engine.startRun({ turnId: turn.id });
    const prepared = await engine.prepareModelCall(rootBranch.id);
    await engine.cancelModelCall({
      modelCallId: prepared.modelCall.id,
      reason: "provider request aborted",
    });
    await engine.cancelRun({ runId: run.id, reason: "user stopped run" });

    const reopened = new ContextEngine({
      store: await JsonContextStore.open(file),
    });
    const graph = await reopened.getRunGraph(run.id);
    expect(graph.run).toMatchObject({
      status: "cancelled",
      cancellationReason: "user stopped run",
    });
    expect(graph.modelCalls).toContainEqual(
      expect.objectContaining({
        id: prepared.modelCall.id,
        status: "cancelled",
        cancellationReason: "provider request aborted",
      }),
    );
  });
});
