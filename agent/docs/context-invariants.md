# Context Engine 不变量

以下规则是实现契约，不是当前数据的偶然形态。

## Conversation 与选择

1. 一个 Conversation 只有一个 root Turn；Turn 的 `parentTurnId` 创建后不可修改。
2. Turn tree 只表达用户语义。Reminder、Steer、Compaction、Model/Tool Call 和 Execution Branch 不会创建或改写 Turn parent。
3. 一个 Turn 的当前选择最多是一个 Run，一个 Run 的当前选择最多是一个 Execution Branch。重新选择是覆盖 selected ID 并追加 `SelectionAuditEvent`，不会删除旧 Run/Branch。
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
6. Observation content 只存一份；ToolResultBlock 保存 observationId 和 binding provenance。

## Model Call 与 Execution

1. 每个 ModelCall 记录精确 `inputContextRevisionId`。Provider continuation 不改变这条逻辑事实。
2. `RunExecutor` 是唯一推进 Branch state 的组件；转换必须经过 exhaustive `transition`，非法转换返回 `INVALID_RUN_STATE_TRANSITION`。
3. 完整 Model Output 一次提交。相同输出重复提交幂等，不同输出冲突。
4. Execution Branch 的 parent 只表达计算分叉，不进入 Turn tree。
5. Branch state 必须精确描述 cursor Context：tool-pending 集合等于全部 unresolved Call，tool-running 指向其中一个 unresolved Call，其余稳定状态不得含 unresolved Call，model-streaming 必须指向以当前 cursor 为精确输入的 started ModelCall。
6. completed ModelCall 保存自身精确的 output Revision 和 completion Safe Point。Continuation 仅在同一 Branch cursor 精确停在该 output Revision 时复用。
7. Provider failure/cancellation 在没有输出提交时不移动 cursor，并把 Branch 恢复到 ready-for-model；重启恢复必须由调用方显式触发。

## Safe Point 与 Steer

1. streaming assistant 输出和 tool-running 外部副作用期间不能建立或应用 Safe Point。
2. Safe Point Context 必须能够完整验证；tool-pending 点允许未完成 Call，但 Runtime 明确记录待处理 IDs。
3. queued Steer 不立即改写 Context。它只能在 before-model-call、完整 model output、完整 tool result 或 paused 边界应用。
4. Steer 遇到尚未执行 Tool Call 时，必须先以 synthetic cancelled Observation/Result 闭合所有 Call；遇到已运行工具时，必须等待真实结果。
5. 一个 Steer 只对应一个 applied Safe Point 和一个 Steer Block。状态与 Block 在同一 Editor transaction 中建立；再次处理为幂等。

## Reminder

1. Reminder 的逻辑 authority 与 provider wire 表达分离；Generic Renderer 保留 system/developer role 和 source Block IDs。
2. Due 顺序固定为 system、developer、createdAt、Reminder ID；相同 anchor 的批量插入保持此顺序。
3. one-model-call Reminder 的 ModelCall input Revision 含注入 Block，输出提交后的 Branch cursor 指向独立 expiry Revision。
4. Sticky Reminder 在后继 Context 中保留，不重复插入。
5. Delivery 记录必须能关联 Reminder、Branch、insert Revision、消费 ModelCall、ordinal 和可选 expiry Revision。
6. 当前 Run-level Reminder 由第一个符合 trigger 的 Branch 消费；sticky 只沿该 Branch 的 Context 后继传播，不回填既有 sibling Branch。

## Store

1. 所有实体按种类访问，领域服务不解析巨大 `unknown` JSON。
2. transaction 在隔离候选副本上运行。回调、引用验证或 adapter 写入失败时，当前完整快照不改变。
3. Json Store 只在临时文件完整写入后原子 rename；启动时 schema 和跨实体引用必须有效。
4. Store update 在运行时比较旧实体并拒绝修改不可变字段；`readonly` 类型不是持久化不变量的唯一防线。
5. Turn parent、ExecutionBranch parent、selection owner、SafePoint lineage 和 applied Steer owner 必须通过完整快照验证。
6. 每个会推进 Branch cursor/state 的高层操作按 Branch ID 串行，并用 expected cursor/state 做最终 compare-and-swap。Provider 等待不持有 Branch lock。
