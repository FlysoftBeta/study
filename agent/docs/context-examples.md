# Context Engine API 示例

下面示例都只使用包入口导出的公开 API。为简洁省略业务侧错误处理；生产调用方可按 `ContextEngineError.code` 分类处理。

## 普通 Turn、Run 与模型调用

```ts
import {
  ContextEngine,
  ScriptedModelProvider,
  type ModelOutput,
} from "context-engine";

const provider = new ScriptedModelProvider([
  { content: "文件的主要风险是未校验输入。" },
]);
const engine = new ContextEngine({ provider });

const conversation = await engine.createConversation({
  mode: "interactive",
  systemInstructions: ["回答必须引用证据。"],
});
const rootTurn = await engine.createTurn({
  conversationId: conversation.id,
  parentTurnId: null,
  userContent: "分析这个文件",
});
const { run, rootBranch } = await engine.startRun({ turnId: rootTurn.id });

// prepareModelCall 只准备并记录，不发网络请求。
const prepared = await engine.prepareModelCall(rootBranch.id);
const output: ModelOutput = await provider.complete({
  messages: prepared.input,
  continuation: prepared.providerContinuation,
});
const committed = await engine.commitModelOutput({
  modelCallId: prepared.modelCall.id,
  output,
});

await engine.selectExecutionBranch({
  runId: run.id,
  branchId: committed.branch.id,
});
await engine.selectRun({ turnId: rootTurn.id, runId: run.id });

// child Turn 继承 selected Branch，不会合并其他探索分支。
const childTurn = await engine.createTurn({
  conversationId: conversation.id,
  parentTurnId: rootTurn.id,
  userContent: "解释第一项风险",
});
await engine.startRun({ turnId: childTurn.id });
```

`runModelCall(branchId)` 是 prepare → provider.complete → commit 的 convenience method。需要自定义调度、重试或 streaming 时，使用上面的拆分流程。

## Compaction

```ts
const current = await engine.getContextRevision(
  committed.branch.contextRevisionId,
);
// 调用方选择一个完整、连续、不会破坏 tool pairing 的历史区间。
const result = await engine.compactBranch({
  branchId: committed.branch.id,
  range: {
    fromBlockId: current.blockIds[1]!,
    throughBlockId: current.blockIds.at(-1)!,
  },
  summary: { content: "用户要求分析文件；历史执行已定位未校验输入。" },
});

if (result.compactionRevision.operation.kind === "compaction") {
  console.log(result.compactionRevision.operation.removedBlockIds);
  console.log(
    await engine.getBlock(result.compactionRevision.operation.summaryBlockId),
  );
}
console.log(result.currentRevision); // 包含 after-compaction Reminder 的最终 cursor
console.log(result.branch);
console.log(result.deliveredReminderIds);
```

包含 system/developer instruction 的 range 或留下孤立 Tool Result 的 range 会失败。旧 Revision 仍可通过其 ID 读取。

## Reminder

```ts
const reminder = await engine.scheduleReminder({
  runId: run.id,
  content: "下一次回答前检查引用。",
  authority: "system",
  trigger: { kind: "before-next-model-call" },
  placement: { kind: "slot", name: "after-system-instructions" },
  lifetime: { kind: "one-model-call" },
});

const next = await engine.prepareModelCall(committed.branch.id);
console.log(next.deliveredReminderIds); // [reminder.id]
await engine.commitModelOutput({
  modelCallId: next.modelCall.id,
  output: { content: "已检查。" },
});
console.log(await engine.getReminder(reminder.id)); // status: expired
```

把 lifetime 改为 `{ kind: "sticky" }` 后，Block 会保留在 Branch 的后继 Context 中。

## Streaming 期间 Steer

```ts
const inFlight = await engine.prepareModelCall(committed.branch.id);
const steer = await engine.queueSteer({
  runId: run.id,
  branchId: committed.branch.id,
  content: "改为重点分析安全影响",
});

// 此时 steer.status 是 queued，Branch Context 没有改变。
await engine.commitModelOutput({
  modelCallId: inFlight.modelCall.id,
  output: { content: "完整的当前输出" },
});
console.log(await engine.getSteer(steer.id)); // applied + SafePoint ID
```

如果完整输出带尚未运行的 Tool Call，Runtime 会先生成 cancelled Tool Results 再插入 Steer。工具已通过 `startTool` 进入 running 后，使用 `commitToolObservation` 提交真实 Observation，Steer 随后才会应用。

## 同一 Tool Call 的多路 Observation

```ts
const toolCall = await engine.prepareModelCall(rootBranch.id);
await engine.commitModelOutput({
  modelCallId: toolCall.modelCall.id,
  output: {
    toolCalls: [
      {
        id: "load-1",
        name: "load",
        arguments: { path: "a.ts" },
        toolRevision: "v1",
      },
    ],
  },
});

const garbage = await engine.recordToolObservation({
  toolName: "load",
  arguments: { path: "a.ts" },
  toolRevision: "v1",
  content: "garbage",
  resultKind: "success",
  provenance: {
    kind: "executed",
    toolName: "load",
    toolRevision: "v1",
    executionId: "exec-a",
  },
});
const useful = await engine.recordToolObservation({
  toolName: "load",
  arguments: { path: "a.ts" },
  toolRevision: "v1",
  content: "useful source",
  resultKind: "success",
  provenance: { kind: "replayed", sourceRunId: run.id, sourceCallId: "load-1" },
});

const branchA = await engine.branchWithToolObservation({
  sourceBranchId: rootBranch.id,
  callId: "load-1",
  observationId: garbage.id,
});
const branchB = await engine.branchWithToolObservation({
  sourceBranchId: rootBranch.id,
  callId: "load-1",
  observationId: useful.id,
});

const callA = await engine.prepareModelCall(branchA.id);
await engine.commitModelOutput({
  modelCallId: callA.modelCall.id,
  output: { content: "结果无效，丢弃。" },
});
const callB = await engine.prepareModelCall(branchB.id);
await engine.commitModelOutput({
  modelCallId: callB.modelCall.id,
  output: { content: "可以继续分析。" },
});

await engine.selectExecutionBranch({ runId: run.id, branchId: branchB.id });
// branchA 仍在 getRunGraph(run.id) 中，source Branch 也未被覆盖。
```

## JSON 重启恢复

```ts
import { ContextEngine, JsonContextStore } from "context-engine";

const first = new ContextEngine({
  store: await JsonContextStore.open("./data/context-engine.json"),
});
// ...执行操作...

const reopened = new ContextEngine({
  store: await JsonContextStore.open("./data/context-engine.json"),
});
console.log(await reopened.getRunGraph(run.id));
```

每个成功 transaction 都持久化完整 schemaVersion 2 快照。v1 文件会在打开时显式迁移；旧 cancelled 记录因原 schema 没有原因字段，会使用固定的“原因不可用”迁移值。这个 adapter 面向单进程嵌入使用。
