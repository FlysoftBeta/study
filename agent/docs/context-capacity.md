# Context Capacity 与 Maintenance

容量管理被拆成三个边界：稳定测量、纯规划、两阶段提交。这样“输入太大”不会被偷偷等同于“可以安全删除最旧消息”，外部 summary Provider 也不会在 Store transaction 中持锁。

## 稳定 sizing 与 Policy

`ContextSizer` 接收精确 Revision、Generic Renderer 产生的 provider-neutral messages 与对应 Blocks，返回 total units 和逐 Block units。默认 `Utf8ContextSizer` 的公式是：

```text
每条 wire message units = 12 + ceil(UTF-8 payload bytes / 3)
```

它对 ASCII、中文和 emoji 使用真实 UTF-8 bytes，结果可重复，但不是任何特定 Provider 的精确 tokenizer。调用方可以注入 provider-specific sizer，同时保留同一 planner/maintenance 协议。

`ContextCapacityPolicy` 包含：

| 字段                                        | 语义                                 |
| ------------------------------------------- | ------------------------------------ |
| `maxInputUnits`                             | 主 Provider 调用前的 hard limit      |
| `maintenanceThresholdUnits`                 | 超过后尝试维护                       |
| `targetAfterCompactionUnits`                | summary generator 的目标提示         |
| `reservedOutputUnits`                       | 为输出预留的容量                     |
| `reservedInterventionUnits`                 | 为即将投递的 Reminder/Steer 预留容量 |
| `minRecentUserMessages`                     | 绝不压缩的最近 user message 数       |
| `minimumCandidateUnits`                     | 候选区间的最小收益门槛               |
| `maxCompactionPassesPerRunBranchInvocation` | 单次 Runtime invocation 的循环上限   |

Policy 只接受有限非负整数，并要求 `target < threshold < max`，两项 reserve 之和小于 max。判断 threshold/hard limit 时，把 measurement 与 reserves 相加。

## Deterministic Planner

`planContextCompaction` 不读写 Store。它只允许压缩 user/assistant、闭合 Tool Call/Result、Historical/Exploration Summary；system/developer/current-state/reminder/steer 都是 barrier。最近配置数量的 user messages 以及其后内容受保护。

Tool protocol analyzer 提供合法 cut indexes，Planner 不会从多 Tool Call batch 中间切开或留下孤立 Result。在每个连续 eligible region 中寻找闭合区间，选择 estimated units 最大者；相同 units 选择起点更早者。结果是 `not-needed`、`planned` 或带稳定 reason 的 `blocked`，例如 `protected-block-barrier`、`recent-window-too-large`、`candidate-too-small`。

## 两阶段 Maintenance

```text
begin transaction
  materialize + measure exact source Revision
  plan
  append Attempt
commit

external generator call (no Store transaction)

commit transaction
  revalidate source Branch/cursor/ordered Block IDs
  create HistoricalSummary + Compaction Revision
  deliver after-compaction Reminder
  create SafePoint + advance Branch
  append sole Completion
commit
```

`beginContextMaintenance` 的 request ID 持久化绑定 exact Policy/Branch 请求，所以 retry 幂等。Attempt 对 not-needed、blocked 和 planned 都留 audit；只有 planned 需要 generator。`commitContextMaintenance` 使用 optimistic source check，任何 intervening Revision 都令它返回 `CONTEXT_MAINTENANCE_STALE`，不会把旧 summary 套到新 Context。

planned decision 同时返回临时 `CompactionSource`：Attempt 仍只持久化有序 source Block IDs，而 source messages 由正常 Model Call 共用的 Store-aware Renderer 针对精确连续区间重新投影。Tool Result 会通过 `observationId` 解引用真实 success/error/cancelled content，Tool Call arguments、Result pairing、role 与 `sourceBlockIds` 保持一致；区间切开聚合 message 或 Tool transaction 会显式失败。Observation payload 不会复制进 Attempt 或 JSON snapshot 的 maintenance collection。

Generator failure/cancellation 通过 `failContextMaintenance` 追加 terminal Completion，Branch 不变。Runtime 在已经持久化 planned Attempt、但因 maintenance budget、pass limit 或 generation 前 abort 主动停止时，先调用 `cancelContextMaintenance`，写入稳定 cancellation code。一个 Attempt 最多一个 Completion；summary 为空、超限、Tool protocol 不合法、stale cursor 或 persistence failure 都不能产生部分 Compaction。只有进程在 begin 后真正崩溃、Runtime 无法确认 generator 是否开始的情况，planned Attempt 才保持无 Completion；reopen 不批量取消，也不猜测外部调用结果。

`ModelCompactionSummaryGenerator` 使用专用 Provider，直接消费上述语义 messages。输入先经过 canonical JSON/UTF-8 byte 上限检查，输出也受 summary byte 上限约束；它拒绝 Tool Calls和空输出，identity 包含 provider name 与 prompt revision，并始终使用 `continuation: null`。`ScriptedCompactionSummaryGenerator` 用于确定性测试。

## Runtime loop 与 hard gate

配置 `AgentRuntimeOptions.contextMaintenance` 后，Runtime 在 `ready-for-model`/`tool-result-committed` 前执行 maintenance loop。每次 summary 调用计入 `maxMaintenanceCalls`，每次成功 Compaction 计入 Policy pass limit。成功后必须重新 materialize/measure；summary 本身仍太大时继续下一 pass 或明确 blocked，不能假装恢复到阈值。

preflight 后可能有 Reminder/Steer 到达，所以最终 `prepareModelCall` 先原子应用 interventions，再对真实 input Revision 测量 hard limit，然后才创建 started ModelCall。hard gate 触发时主 Provider 调用数和 ModelCall audit 都保持为零；Runtime 最多重入 maintenance loop 一次，防止无限 retry。

Runtime 通过 `context-measured`、`context-maintenance-planned/completed/failed`、`context-capacity-blocked` 事件提供旁观式可观测性。达到 call/pass limit、没有合法候选、压缩后仍超限时分别返回 `budget-exhausted` 或 `context-capacity-blocked`，Branch 保持可恢复。

Compaction 创建新的逻辑 ancestry。旧 ModelCall continuation 只有在 Branch cursor 精确等于它的 output Revision 时才可复用，因此 Compaction 后第一次主调用为 null；Prefix Squash 同理。完整配置示例见 [context-examples.md](./context-examples.md)。
