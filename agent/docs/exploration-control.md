# Exploration Control

Exploration Control 解决的是“允许 Agent 临时尝试，但不要把失败路径永久塞进后续 Context”。它不删除历史，也不把隐藏的 messages stack 放进 Runtime；它用 Prefix Checkpoint、immutable Scope/Closure 和 Prefix Squash 表达可恢复边界。

## 领域结构

```text
Prefix Checkpoint (Cprefix)
  └─ Exploration Scope open
       └─ source Branch: Cprefix → ... → Csource
            ├─ close keep/abandon → same Branch, same Csource
            └─ close squash
                 ├─ source disposition = superseded-by-squash
                 └─ result Branch: Cprefix → Csummary
```

`ExplorationScope` 记录 Run、精确 owner Branch、Checkpoint、goal、actor 和 openedAt。active 状态是“尚无对应 `ExplorationClosure`”。`ExplorationClosure` 固化 source head、disposition、可选 retained summary、Squash audit/result Branch 与 actor；这些实体都不可更新。

第一版不支持嵌套 Scope。Checkpoint 必须属于相同 Branch/Run并位于当前 Context lineage，open/close 只能发生在 Tool protocol 已闭合的 active Branch。`keep` 保留探索并继续原 Branch；`abandon` 只关闭 Scope，source trace 仍保留供上层选择；`squash` 要求非空 summary 与 `externalEffectsAssertion: "none-or-read-only"`。这个 assertion 只是调用方/模型声明，不是安全证明：Context 层还会检查 Checkpoint 后的持久化 Tool Call、Observation 和精确 revision provenance。

Exploration 是 Runtime 强制的只读执行区域。`retryMode: "read-only"` 可以执行；`retryMode: "idempotent"` 只说明重复写相对安全，并不等于只读，因此 handler 会在进入前被拦截，Call 仍以 `EXPLORATION_TOOL_NOT_READ_ONLY` error Observation 合法闭合。Observation 的 `policy-blocked` provenance 证明 handler 未进入；实际执行记录必须持久化 `effectClassification: "read-only"` 才能授权 squash。revision 不匹配、旧记录缺少 classification、synthetic/replayed 证据不足或恢复自不确定 `tool-running` 时一律 fail closed，但 Scope 仍可用 keep/abandon 关闭。

## 手工 API 与幂等

`createPrefixCheckpoint`、`openExplorationScope`、`closeExplorationScope`、`getExplorationScope`、`getExplorationClosure`、`getActiveExplorationScope` 是不依赖模型的领域 API。open/close 要求调用方提供稳定 `requestId`。Store 保存 operation kind、canonical input fingerprint 和 result entity：完全相同的重试返回原结果，同 ID 不同输入返回 conflict。

`squash` 的 public close request 绑定 Closure；内部 Prefix Squash 使用独立派生 request ID。两条 audit 在同一个 Store transaction 中提交，但仍能独立查询。source Branch/Revision/Blocks 不删除，result Revision 的 parent 是 Checkpoint Revision，因此 source head 与 result head 在逻辑 ancestry 上明确分叉。

## Runtime control Tool

只有显式设置以下选项才启用：

```ts
const runtime = new AgentRuntime({
  contextEngine: engine,
  tools,
  contextControl: { exploration: "enabled" },
});
```

Runtime 向 Provider 增加两个 revision `1` 的定义：

- `context.exploration.open({ goal })`
- `context.exploration.close({ disposition: "keep" })`
- `context.exploration.close({ disposition: "squash", retainedSummary, externalEffectsAssertion: "none-or-read-only" })`

`context.*` 是保留 namespace，业务 `ToolRegistry` 不允许覆盖。参数必须是 plain JSON object、只含 schema 声明的 exact keys；goal 与 summary 做 trim 和 UTF-8 byte 上限验证。

启用后，`prepareModelCall` 在投递 Reminder/应用 Steer 后、创建 started ModelCall 的同一 transaction 中建立 candidate Prefix Checkpoint，因此它和模型真正看到的 input Revision 精确相同。模型返回 control Tool 时，该 Call 必须独占 batch。mixed batch、非法参数、没有 active Scope 等模型可纠正错误会写入专用 `context-control` error Observation，闭合 Tool protocol 后让模型继续；业务 Tool handler不会被调用。

open/close 的 Tool Result binding 与 Scope mutation 原子提交。squash 还在同一 transaction 中 supersede source、创建 result Branch/Revision 和 Closure。Runtime 随后把进程内 Branch driver lease 转移给 result Branch；转移冲突返回 `branch-handoff-conflict`。即使另一个 Runtime 不共享 lease，source 的 durable disposition 仍会阻止继续执行。

如果模型在 Scope active 时直接返回无 Tool 的最终输出，Runtime 不会自动 squash。它会先用 `runtime-policy/final-output-with-active-scope` actor 自动提交 lossless `keep` Closure，重新读取 Closure 指向的 result Branch，再完成该 Branch。底层 `completeBranch()` 也拒绝 active Scope，因而正常路径不能产生 `completed + active Scope`。

## 故障与恢复语义

- Provider 返回前没有 Scope mutation；只有完整 Tool Call 被 Runtime 处理时才提交。
- 参数错误是模型协议错误，作为 Observation 进入 Context；Store/CAS/adapter 错误不转换成 Observation。
- transaction 或 JSON rename 失败时，Tool Result、Scope/Closure、Squash 和 Branch cursor 全部不可见。
- 进程在 open 后退出，Scope 仍显式 active；重开后可由同 Branch 继续或显式 close。
- 进程在 squash transaction 提交后退出，source 已 durable superseded，result Branch 可单独恢复驱动。
- external Tool side effect 不会回滚；因此 assertion 不能覆盖持久化执行证据，无法证明只读时只能 keep/abandon。

完整手工 keep/squash sequence 见 [context-examples.md](./context-examples.md)，跨实体检查规则见 [context-invariants.md](./context-invariants.md)。
