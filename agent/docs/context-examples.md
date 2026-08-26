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

## Exploration：garbage Tool result 后 squash

下面序列从一个 fresh、`ready-for-model` Branch 开始。Checkpoint 是稳定返回点；探索中的 Tool 结果与模型结论仍完整保留在 source trace，只有 result Branch 的逻辑 Context 回到 Prefix 并追加 retained summary。

```ts
const checkpoint = await engine.createPrefixCheckpoint({
  branchId: rootBranch.id,
});
const scope = await engine.openExplorationScope({
  branchId: rootBranch.id,
  checkpointId: checkpoint.id,
  goal: "尝试只读搜索，若证据无效则回退",
  requestId: "manual-open-search-1",
});

const searchCall = await engine.prepareModelCall(rootBranch.id);
await engine.commitModelOutput({
  modelCallId: searchCall.modelCall.id,
  output: {
    toolCalls: [
      {
        id: "search-1",
        name: "search",
        arguments: { query: "candidate" },
        toolRevision: "1",
      },
    ],
  },
});
const garbage = await engine.recordToolObservation({
  toolName: "search",
  arguments: { query: "candidate" },
  toolRevision: "1",
  content: { hits: [], note: "irrelevant result" },
  resultKind: "success",
  provenance: {
    kind: "executed",
    toolName: "search",
    toolRevision: "1",
    executionId: "search-execution-1",
  },
});
await engine.commitToolObservation({
  branchId: rootBranch.id,
  callId: "search-1",
  observationId: garbage.id,
  bindingEffect: {
    kind: "executed",
    classification: "read-only",
    executionId: "search-execution-1",
  },
});
const conclusion = await engine.prepareModelCall(rootBranch.id);
const explored = await engine.commitModelOutput({
  modelCallId: conclusion.modelCall.id,
  output: { content: "该搜索路径没有提供有效证据。" },
});

const closure = await engine.closeExplorationScope({
  scopeId: scope.id,
  sourceBranchId: rootBranch.id,
  disposition: "squash",
  retainedSummary: "只读搜索没有有效命中；不要重复该查询。",
  externalEffectsAssertion: "none-or-read-only",
  requestId: "manual-close-search-1",
});
const source = await engine.getBranch(rootBranch.id);
const resultBranch = await engine.getBranch(closure.resultBranchId);
console.log(source.disposition); // superseded-by-squash；explored trace 仍可查询
console.log(resultBranch.contextRevisionId); // Prefix + ExplorationSummary

// 后续执行必须从 result Branch 继续，旧 continuation 不复用。
const resumed = await engine.prepareModelCall(resultBranch.id);
console.log(resumed.providerContinuation); // null
console.log(explored.branch.contextRevisionId); // source head 仍可 inspect/diff
```

## Exploration：useful trace 后 keep

`keep` 不创建新 Branch，也不改写已有 Revision；Closure 只是把“这段探索正式纳入后续历史”变成持久事实。

```ts
const keepCheckpoint = await engine.createPrefixCheckpoint({
  branchId: usefulBranch.id,
});
const keepScope = await engine.openExplorationScope({
  branchId: usefulBranch.id,
  checkpointId: keepCheckpoint.id,
  goal: "验证替代解释",
  requestId: "manual-open-useful-1",
});
const usefulCall = await engine.prepareModelCall(usefulBranch.id);
const usefulOutput = await engine.commitModelOutput({
  modelCallId: usefulCall.modelCall.id,
  output: { content: "替代解释被证据支持，应保留。" },
});
const kept = await engine.closeExplorationScope({
  scopeId: keepScope.id,
  sourceBranchId: usefulBranch.id,
  disposition: "keep",
  requestId: "manual-close-useful-1",
});

console.log(kept.resultBranchId === usefulBranch.id); // true
console.log(kept.resultRevisionId === usefulOutput.branch.contextRevisionId); // true
console.log(await engine.getActiveExplorationScope(usefulBranch.id)); // null
```

手工 API 另外接受 `disposition: "abandon"`。它关闭 Scope 并保留 source trace 供审计，但不会生成 Prefix Squash；上层可自行选择其他 Execution Branch。

## 自动容量维护：plan → summary → compaction → hard gate

```ts
import {
  AgentRuntime,
  ContextEngine,
  ModelCompactionSummaryGenerator,
  ToolRegistry,
  Utf8ContextSizer,
} from "context-engine";

const maintainedEngine = new ContextEngine({
  store,
  provider: mainProvider,
  contextSizer: new Utf8ContextSizer(),
});
const runtime = new AgentRuntime({
  contextEngine: maintainedEngine,
  tools: new ToolRegistry(),
  contextControl: { exploration: "enabled" },
  contextMaintenance: {
    policy: {
      maxInputUnits: 32_000,
      maintenanceThresholdUnits: 25_000,
      targetAfterCompactionUnits: 18_000,
      reservedOutputUnits: 4_000,
      reservedInterventionUnits: 1_000,
      minRecentUserMessages: 2,
      minimumCandidateUnits: 2_000,
      maxCompactionPassesPerRunBranchInvocation: 2,
    },
    summaryGenerator: new ModelCompactionSummaryGenerator({
      provider: maintenanceProvider,
      promptRevision: "compaction-v1",
    }),
  },
});

const result = await runtime.runBranch({
  branchId: maintainedRootBranch.id,
  budget: {
    maxModelCalls: 16,
    maxToolCalls: 32,
    maxMaintenanceCalls: 2,
    maxElapsedMs: 10 * 60_000,
  },
});
```

Runtime 先追加 Maintenance Attempt；只有 `planned` 才在 transaction 外调用 summary generator，然后 optimistic commit Compaction 并重新测量。`prepareModelCall` 最后对已投递 Reminder/Steer 的真实 Revision 做 hard gate。没有安全候选、达到 pass/budget、或压缩后仍超过 hard limit 时，`result.status` 是 `context-capacity-blocked`/`budget-exhausted`，主 Provider 不会被调用。

## 只读 inspect、diff 与 Branch explanation

```ts
import { renderBranchExplanationText } from "context-engine";

const inspection = await engine.inspectContextRevision({
  revisionId: closure.resultRevisionId,
  includeContent: true,
});
console.log(inspection.lineage); // root → target
console.log(inspection.blocks); // preview 最多 200 Unicode code points

const diff = await engine.diffContextRevisions({
  fromRevisionId: explored.branch.contextRevisionId,
  toRevisionId: closure.resultRevisionId,
});
console.log(diff.relationship); // unrelated：两者在 Prefix 后分叉
console.log(diff.removedMiddleBlockIds, diff.insertedMiddleBlockIds);

const explanation = await engine.explainExecutionBranch(closure.resultBranchId);
const text = renderBranchExplanationText(explanation);
console.log(text); // 稳定且不含 Context/Tool payload 正文
```

这些调用不会投递 Reminder、恢复 ModelCall、创建 Revision 或修复 warning；可以安全地对 reopen 后的 JSON Store 使用。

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

每个成功 transaction 都持久化完整 schemaVersion 6 快照。旧文件会沿显式迁移链补齐 cancellation metadata、Prefix、Exploration/request ledger 和 Maintenance collections；version 4 的 executed Tool provenance 不会被补造 effect classification；version 5 的 Tool Result 若没有 binding evidence 则迁移为 `unknown`，不根据 Observation provenance 猜测 executed/replayed。迁移不会伪造 Scope Closure、Maintenance Completion 或 recovery decision。非法的 terminal Branch + active Scope 快照会被拒绝。这个 adapter 面向单进程嵌入使用。
