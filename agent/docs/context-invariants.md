# Context Engine 不变量

以下规则是实现契约，不是当前数据的偶然形态。

## Conversation 与选择

1. 一个 Conversation 只有一个 root Turn；Turn 的 `parentTurnId` 创建后不可修改。
2. Turn tree 只表达用户语义。Reminder、Steer、Compaction、Model/Tool Call 和 Execution Branch 不会创建或改写 Turn parent。
3. 一个 Turn 的当前选择最多是一个 Run，一个 Run 的当前选择最多是一个 Execution Branch。active Run 重新选择会覆盖 selected ID 并追加 `SelectionAuditEvent`，不会删除旧 Run/Branch；terminal Run 的 selected ID 冻结，同 ID 重复选择幂等。
4. child Turn 只能继承 parent Turn 显式 selected Run 的显式 selected Branch。不能以“最新”或“最后写入”猜测。

## Context Revision

1. Block 和 Revision 创建后不可更新。Store 只提供 `insertBlock`、`insertRevision`，没有 update 方法。
2. Revision 保存完整有序 Block ID 快照；同一个 Block ID 至多出现一次，所有 ID 必须存在。
3. Anchor/range 以稳定 Block ID 表达。缺失、重复或反向 endpoint 必须失败，不能猜测相邻位置。
4. 从同一 base Revision 创建多个 child 是 Context 分支；任一 child 都不能修改 base 或 sibling 数组。
5. 除 initial creation 外，revision 变换不能插入、删除或重排 system/developer instruction Block。
6. Compaction 不移动 Branch cursor；Runtime/Facade 在成功后显式推进目标 Branch。原 Revision、原 Blocks、Turn tree 和既有 ModelCall input 均保留。
7. Historical Summary 是低权威历史数据。Renderer 不得把它当作 system/developer instruction。
8. Compaction 把已闭合的 Tool Call/Result 当作原子 transaction；不能只覆盖其中一方，也不能覆盖尚未闭合的 Tool Call。

## Tool protocol

1. Tool Result 必须位于同一 Context 中已知 Tool Call 之后。
2. 同一 Context 中 Tool Call ID 唯一，每个 Call 最多绑定一个 Result。
3. 删除 Tool Call 却保留 Result、孤立 Result、重复 Result、未知 Observation 都是 `TOOL_PROTOCOL_ERROR`。
4. 普通 Model Call 的输入必须闭合所有 Tool Calls。只有 Runtime 明确处于 `tool-pending` 的 Safe Point 验证允许未闭合协议，且不能直接 prepare 下一次普通 Model Call。
5. 非 synthetic Observation 必须与 Tool Call fingerprint 完全一致；不兼容导入不得伪装为真实结果。
6. Observation content 只存一份；ToolResultBlock 保存 observationId 和这次绑定的 `origin.effect`。effect 不随 Observation 被其他 Branch 复用。
7. active Exploration Scope 内只允许 `read-only` Tool handler；`idempotent` 不等于只读。策略前置拦截必须用 binding `policy-blocked` 表示，不能伪装成 handler failure。

## Model Call 与 Execution

1. 每个 ModelCall 记录精确 `inputContextRevisionId`。Provider continuation 不改变这条逻辑事实。
2. `RunExecutor` 是唯一推进 Branch state 的组件；转换必须经过 exhaustive `transition`，非法转换返回 `INVALID_RUN_STATE_TRANSITION`。
3. 完整 Model Output 一次提交，并在 Provider 边界运行时验证。相同输出重复提交幂等，不同输出冲突；非法 Provider 输出必须 fail 对应 ModelCall 并恢复 Branch，Store/CAS 错误不得伪装成输出验证失败。
4. Execution Branch 的 parent 只表达计算分叉，不进入 Turn tree。
5. Branch state 必须精确描述 cursor Context：tool-pending 集合等于全部 unresolved Call，tool-running 指向其中一个 unresolved Call，其余稳定状态不得含 unresolved Call，model-streaming 必须指向以当前 cursor 为精确输入的 started ModelCall。model-output-committed 表示无 Tool 的完整最终输出已经持久化，可直接完成 Branch；若之后应用 Steer，状态必须持久化为 ready-for-model。
6. completed ModelCall 保存自身精确的 output Revision 和 completion Safe Point。Continuation 仅在同一 Branch cursor 精确停在该 output Revision 时复用。
7. Provider failure/cancellation 在没有输出提交时不移动 cursor，并把 Branch 恢复到 ready-for-model；重启恢复必须由调用方显式触发。
8. completed Run 必须选择属于自己的 completed Branch；failed Run 若有 selected Branch，该 Branch 必须 failed。选择 completed/failed Branch 会同步终结 active Run，selected Branch 自身完成/失败也会同步终结 Run。
9. completed、failed、cancelled Run 不允许换选或继续执行 Branch。Run 与 ModelCall 仅在 cancelled 状态允许非空 `cancellationReason`，原因一旦终结写入便不可修改。
10. Branch 进入 completed 或 failed 前必须没有 active Exploration Scope；最终模型输出遗留的 Scope 由 Runtime 以明确 policy actor 自动 keep，不能自动 squash。底层 `failBranch` 采用同一拒绝策略。

## Safe Point 与 Steer

1. streaming assistant 输出和 tool-running 外部副作用期间不能建立或应用 Safe Point。
2. Safe Point Context 必须能够完整验证；tool-pending 点允许未完成 Call，但 Runtime 明确记录待处理 IDs。
3. queued Steer 不立即改写 Context。它只能在 before-model-call、完整 model output、完整 tool result 或 paused 边界应用。
4. Steer 遇到尚未执行 Tool Call 时，必须先以 synthetic cancelled Observation/Result 闭合所有 Call；遇到已运行工具时，必须等待真实结果。
5. 一个 Steer 只对应一个 applied Safe Point 和一个 Steer Block。queued→applied、Block、Revision 与 Branch cursor 必须在同一 Store transaction 中提交；applied Block 所在 Revision 必须位于目标 Branch 当前 lineage，再次处理为幂等。

## Reminder

1. Reminder 的逻辑 authority 与 provider wire 表达分离；Generic Renderer 保留 system/developer role 和 source Block IDs。
2. Due 顺序固定为 system、developer、createdAt、Reminder ID；相同 anchor 的批量插入保持此顺序。
3. one-model-call Reminder 的 ModelCall input Revision 含注入 Block，输出提交后的 Branch cursor 指向独立 expiry Revision。
4. Sticky Reminder 在后继 Context 中保留，不重复插入。
5. Delivery 记录必须能关联 Reminder、Branch、insert Revision、消费 ModelCall、ordinal 和可选 expiry Revision。
6. 当前 Run-level Reminder 由第一个符合 trigger 的 Branch 消费；sticky 只沿该 Branch 的 Context 后继传播，不回填既有 sibling Branch。
7. due 必须在持有最新 snapshot 的写 transaction 内重算。scheduled→active、deliveryCount、Block/Revision/Delivery 与消费 Branch cursor 原子提交；失败后 Reminder 仍 scheduled 且没有可见 Delivery。
8. 每个 Delivery 的 inserted Revision 必须位于其 Branch 当前 lineage，Reminder `deliveryCount` 必须等于持久化 Delivery 数量。

## Prefix Squash 与 Exploration

1. Prefix Checkpoint 必须属于精确 Run/Branch，指向该 Branch lineage 内协议已闭合的稳定 Revision；Runtime candidate Checkpoint 必须与 started ModelCall 的精确 input Revision 相同。
2. Prefix Squash 只接受 active source Branch、精确 expected source head 和 Checkpoint→head ancestry。source streaming、tool-pending、tool-running 或带不可丢弃 authority/intervention 的 suffix 必须失败。
3. Squash 不删除 source trace。它创建 Prefix-derived result Revision 和 result Branch，并把 source disposition 原子改为 `superseded-by-squash`；旧 Branch 即使 state 看似可执行也必须由 disposition 拦截。
4. Retained exploration summary 永远是低权威 user 历史数据，并保存 Checkpoint、source Branch 与 source head provenance。自动 Exploration squash 不允许空 residue，以免模型回到相同 Prefix 重复探索。
5. 第一版同一 owner Branch 最多一个未关闭 Exploration Scope。active 状态由 Scope 没有 Closure 推导；`keep`/`abandon` 不创建无意义 Branch，`squash` 必须在同一 transaction 中提交 Closure、Prefix Squash 和 Branch supersession。
6. Scope 的 Checkpoint 必须属于其精确 owner Branch；Closure source 必须是相同 Branch/Run，source head 必须仍从 Prefix 派生，且 close 时 Tool protocol 已闭合。
7. 每个公开 open/close/control `requestId` 绑定 operation kind、canonical input fingerprint 和一个持久化结果。同 ID 同输入返回原结果；同 ID 不同输入必须冲突。
8. Runtime-owned Context control Tool 不进入业务 Tool handler。参数错误转为 error Observation 并闭合协议；领域 CAS/Store 冲突不得伪装为模型参数错误。
9. Control Tool 必须是一个 Model Output 中唯一的 Tool Call。open/close、Tool Result binding 和 Scope lifecycle 必须原子可见，不能留下半开的协议边界。
10. Squash control 完成后，Runtime 只有在取得 result Branch driver lease 后才能继续；lease transfer 失败返回明确 handoff conflict，不能同时驱动 source/result。
11. `externalEffectsAssertion` 只是协议声明。Squash 必须沿 checkpoint→source head 的不可变 lineage 审计每一个引入的 Tool Result **binding effect**；Historical/Exploration Summary 不是 effect proof。`executed + read-only`、`replayed`、`policy-blocked` 与 `context-control` 可通过；`executed + idempotent`、`unknown`、缺失或不一致 evidence 一律 fail closed。Compaction 不得擦除较早 Revision 中的 binding。
12. Observation provenance 描述可复用结果从何而来；Binding effect 描述当前 Call 是否执行了 handler。两者不可互相推断。
13. Branch 进入 completed 或 failed 前必须没有 active Exploration Scope。该检查发生在 Branch completion/failure 事务内。ContextEngine 拒绝非法终态，不自动 keep/squash/abandon。

## Context Capacity 与 Maintenance

1. Capacity 单位由注入的 `ContextSizer` 定义。默认 UTF-8 sizer 的结果必须只依赖 provider-neutral wire payload，并对相同输入稳定；不得把 estimator units 描述为精确 token。
2. Policy 所有字段必须是有限非负整数，`targetAfterCompactionUnits < maintenanceThresholdUnits < maxInputUnits`，输出与 intervention reserve 之和必须小于 hard limit。
3. Planner 是只读确定性函数。system/developer/current-state/reminder/steer、最近配置数量的 user messages 以及 Tool Call/Result protocol 边界都不可被破坏。
4. Planner 选择 eligible interval 中 units 最大的区间；相同 units 选择起点更早者。小于 `minimumCandidateUnits` 或没有闭合区间时必须返回 stable blocked reason。
5. Maintenance Attempt 是 append-only 的第一阶段事实，记录精确 Branch、source Revision、Policy、Measurement 与 Plan。相同 begin request 重试幂等，不同输入不得复用结果。
6. Summary generator 必须在 Store transaction 外执行。未完成 Attempt 在 reopen 后保持未完成，不自动提交、重试或猜测外部结果。
7. Generator 输入必须是由正式 Store-aware Renderer 构造的 exact source projection；Tool Result 必须解引用 Observation content，Attempt 只保存结构证据 Block IDs。
8. Commit 必须重新验证 Branch 仍 active、cursor 等于 source Revision、计划中的有序 source Block IDs 未漂移；stale commit 失败且不能改变 Context。
9. 成功 commit 在一个 transaction 中写入 summary Block、Compaction Revision、after-compaction interventions、Safe Point、Branch cursor 和 sole Completion。任一验证/持久化失败都不能部分可见。
10. Generator failure/cancellation 只追加 sole terminal Completion，Branch cursor 与 Context 不变。相同完成重试只有内容完全一致时幂等。
11. `prepareModelCall` 必须在创建 started ModelCall 前对投递后的真实 Revision执行 hard gate。超过 `maxInputUnits` 时 Provider 不被调用且没有 started audit。
12. Runtime 的 maintenance pass 与 call budget 属于一次 `runBranch` invocation；达到上限或压缩后仍超限必须停止，不能无限 loop 或把超限输入送给主 Provider。
13. Compaction/Prefix Squash 后的首次主 ModelCall continuation 必须为 null；summary generator 的 Provider continuation 也不得进入 Agent Branch。
14. Runtime 在 planned Attempt 后明知不会调用 generator 时必须提交唯一 cancelled Completion，并使用稳定的 budget/pass-limit/pre-generation-abort reason。无 Completion 只表示真实 crash/in-flight uncertainty。

## Diagnostics

1. Diagnostics 只调用 `ContextStore.read`。它不能创建 Revision/SafePoint、投递 Reminder、应用 Steer、恢复 execution、调用 Provider 或修复数据。
2. Revision lineage 必须严格沿 `parentRevisionId` 验证并以 root→target 返回。missing parent 与 cycle 是稳定的 lineage error，不能从相同 Block snapshot 猜测 ancestry。
3. Inspection 默认 `includeContent: false`。显式开启时正文 preview 每 Block 最多 200 Unicode code points并标记 truncation；Tool arguments/result 只返回安全结构摘要，不展开 payload value。
4. Renderer 与 Diagnostics 必须共用一个 exhaustive Block authority 映射；Historical/Exploration Summary 不得提升为 system/developer authority，Reminder 使用自身显式 authority。
5. Revision diff 只声明 common-prefix/common-suffix 的单 splice explanation。它必须报告 same/forward/reverse/unrelated relationship，只有可证明 ancestry 时才返回 operation lineage。
6. Branch explanation 中列表按领域 timestamp 后按 ID 稳定排序；warnings 只从现有事实推导，不触发 mutation。
7. Debug text 必须稳定、无 ANSI、无当前机器路径、不依赖 object key 枚举顺序，并且不渲染完整 Context/Tool 内容。

## Store

1. 所有实体按种类访问，领域服务不解析巨大 `unknown` JSON。
2. transaction 在隔离候选副本上运行。回调、引用验证或 adapter 写入失败时，当前完整快照不改变。
3. Json Store 只在临时文件完整写入后原子 rename；启动时 schema 和跨实体引用必须有效。
4. Store update 在运行时比较旧实体并拒绝修改不可变字段；`readonly` 类型不是持久化不变量的唯一防线。
5. Turn parent、ExecutionBranch parent、selection owner、SafePoint lineage 和 applied Steer owner 必须通过完整快照验证。
6. 每个会推进 Branch cursor/state 的高层操作按 Branch ID 串行，并用 expected cursor/state 做最终 compare-and-swap。Provider 等待不持有 Branch lock。
7. Steer/Reminder 的 transaction-scoped Editor mutation 不得调用 `store.transaction()`；外层 Executor transaction 是 intervention 状态与 cursor 的唯一提交边界。
8. 完整 snapshot validator 独立验证 Run/selected Branch 终态、cancellation metadata，以及 Steer/Reminder delivery lineage，不能依赖 facade 已按正确顺序调用。
9. schemaVersion 6 snapshot 必须持久化 Prefix、Exploration、request ledger、Maintenance collections、Tool Result binding effect 与 Runtime policy actor。version 5→6 把缺少 binding evidence 的 Tool Result 迁移为 `unknown`，不得根据 `ToolObservation.provenance.effectClassification` 猜测 executed/replayed。version 4 迁移不得为旧 executed Observation 伪造 effect classification；旧 schema migration 只能补入可确定的默认/缺省事实，不能伪造 Closure、Completion 或 recovery 决策。非法的 terminal Branch + active Scope 快照被拒绝，不会被修复成 Closure。
