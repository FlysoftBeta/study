# Context Diagnostics

最终 materialized messages 无法回答一段内容为何出现、来自哪次干预、哪个 Branch 被 squash，或一个 unfinished Maintenance Attempt 是否影响了 cursor。Diagnostics 因此是 Context Engine 的正式只读 API，而不是上层直接读取 Store snapshot 的调试捷径。

所有接口都只执行 `ContextStore.read`：不创建 Revision/SafePoint、不投递 Reminder或应用 Steer、不恢复 started ModelCall、不调用 Provider，也不根据 warning 自动修复状态。

## Revision inspection

```ts
const inspection = await engine.inspectContextRevision({
  revisionId,
  includeContent: true,
});
```

结果包含完整 immutable Revision、严格 root→target lineage、按 Revision 顺序的 Block metadata，以及 Tool protocol 是否闭合和 pending Call IDs。lineage 只沿 `parentRevisionId`；missing parent/cycle 返回 `REVISION_LINEAGE_ERROR`，不会从相同 Block arrays 猜测关系。

`includeContent` 默认 false，所有 `contentPreview` 为 null。显式 true 时，每个文本 Block 最多返回 200 Unicode code points并用 `contentPreviewTruncated` 标记；Unicode code point 截断不会切开 surrogate pair。Tool Call arguments 与 Tool Result observation content 只显示 value type、array length 或排序后的 object key names，不显示 payload values。

Block authority 由 Renderer 与 Diagnostics 共用的 exhaustive 表决定。system/developer instructions 保持高权威；assistant/tool protocol 保持对应 role；Historical/Exploration Summary 是 user authority；Steer/Current State 是 user；Reminder 使用自身 system/developer authority。

## Sequence splice diff

```ts
const diff = await engine.diffContextRevisions({
  fromRevisionId,
  toRevisionId,
});
```

Diff 对两个完整 Block ID 序列计算 common prefix、common suffix、removed middle 和 inserted middle。它是一次可解释 splice，不声称是任意序列的最小编辑脚本。`relationship` 明确区分 `same`、`from-ancestor-of-to`、`to-ancestor-of-from`、`unrelated`；只有前/后 ancestry 可证明时才返回带 forward/reverse direction 的 operation lineage。

普通 append/insert 的 removed middle 通常为空；Compaction 是 removed source range + inserted summary；Prefix Squash source head 到 result head 通常是 unrelated，但 sequence splice 仍可显示被探索 suffix 与 retained residue。任何 endpoint 或 ancestor parent 缺失、cycle 都是结构化错误。

## Branch explanation 与 warnings

`explainExecutionBranch(branchId)` 一次性聚合：

- Run/Turn、Branch state/disposition、当前 Revision与 selection；
- root→target Execution parent chain 和 Context lineage；
- 每次 ModelCall 的 input/output Revision；
- Safe Points、queued/applied/cancelled Steers；
- scheduled/active/expired/cancelled Reminders 与 Deliveries；
- Prefix Checkpoints、Prefix Squash Records；
- active/closed Exploration Scopes；
- Maintenance Attempts 与可选 Completions。

所有时间序列先按领域 timestamp、再按 ID 排序。warnings 是纯规则结果，当前覆盖稳定 state 含 pending Tool protocol、streaming state 与 started ModelCall 不匹配、非 streaming state 仍有 started calls、同 Branch 多个 started calls、superseded Branch 仍保留非终态 state、active Scope Prefix 不在 lineage、Maintenance Attempt 无 Completion、ModelCall input 不在当前 Branch lineage。Runtime 主动停止而写入的 cancelled Completion 不会被报告为外部生成仍可能进行；只有真实无 Completion 的 crash/in-flight Attempt 才触发该 warning。warning 表示值得检查，不等于 Diagnostics 已改变或可以安全修复事实。

## 稳定文本

```ts
const explanation = await engine.explainExecutionBranch(branchId);
const text = renderBranchExplanationText(explanation);
```

Renderer 是不依赖 `console` 的纯函数。输出固定 section 顺序、稳定 IDs/counts、ModelCall input/output、lineage 和排序后 warnings；不使用 ANSI color、不包含当前机器路径、不枚举不稳定 object keys，也不输出 Context/Tool payload 正文。它适合 snapshot test、support bundle 和人工 code review，但不替代结构化 explanation。

JSON reopen 前后，只要领域 snapshot 未改变，结构化 explanation 与稳定文本应保持一致。API 示例见 [context-examples.md](./context-examples.md)，review invariants 见 [context-invariants.md](./context-invariants.md)。
