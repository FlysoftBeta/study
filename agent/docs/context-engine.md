# Context Engine 设计

Context Engine 的核心任务不是维护一个不断增长的 messages 数组，而是回答三个不同的问题：用户从哪里继续、系统实际上执行了什么、某次模型调用究竟看见了什么。第一版因此保留三套相关但互不替代的结构。

```text
Conversation
└─ Turn tree                         用户可见的语义分支
   └─ selected Run

Run
└─ Execution Branch graph           模型/工具的真实执行与探索
   └─ ModelCall(inputRevisionId)

ContextRevision
└─ ordered immutable Block IDs      模型真正消费的线性文档
   ├─ child: compaction
   ├─ child: reminder injection
   └─ child: alternative observation
```

## 三层结构如何配合

`Conversation` 是物理容器，并持有仅含初始 system/developer instructions 的 `initialContextRevisionId`。`Turn` 是用户语义节点：它只记录 parent Turn、这次用户输入的 Block，以及显式选择的 Run。Reminder、Steer、Compaction、Tool Call 和 Tool Result 都不会创建 Turn。这样调试细节不会污染用户看到的对话树。

一次 `startRun` 会先确定 base Context。root Turn 从 Conversation 初始 Context 开始；child Turn 必须从 parent Turn 的 `selectedRunId` 再到该 Run 的 `selectedBranchId`，没有显式选择就失败。随后只把当前 Turn 的输入 Block append 到 base，创建 Run 和 root Execution Branch。显式 `baseContextRevisionId` 必须沿 revision parent 链回到同一 Conversation 的初始 Revision；它表达的是“追加当前 Turn 输入前的 base”，如果已经包含相同输入，Block 唯一性校验会拒绝重复。

`prepareModelCall` 在可调用状态建立 Safe Point，应用已排队 Steer，触发 Reminder，验证并 materialize 当前 Revision，然后创建 `ModelCall(status=started)`。准备步骤不访问网络。调用方通常使用 `runModelCall` convenience method；需要在 Provider 等待前观察持久化 ModelCall ID 的过程编排器，可以依次调用 `prepareModelCall` 与 `runPreparedModelCall`，后者仍由 Context Engine 负责 Provider failure/cancellation 的领域终结。每个 ModelCall 永久记录 `inputContextRevisionId`；后来的 Compaction 或 Intervention 不会回写它。

`commitModelOutput` 只接受经过运行时验证的完整输出：content 必须是 string，Tool Calls 必须具有合法 name、revision、可 canonicalize arguments 和不重复的显式 Call ID，且输出不能同时缺少文本和 Tool Calls。文本和 Tool Calls 被转换成不可变 Blocks，并 append 到 ModelCall 的精确输入 Revision。相同输出的重复提交幂等，不同输出会返回 `STORE_CONFLICT`。Provider convenience path 收到非法输出时以 `INVALID_PROVIDER_OUTPUT` fail ModelCall 并恢复 Branch；直接调用 `commitModelOutput` 的非法提交只会被拒绝，仍保留 started/model-streaming，使调用方可以修正后重提。Store persistence 或 CAS 错误不会被重新标记为 Provider output failure。完成时 ModelCall 保存自身精确的 `outputContextRevisionId` 和 `completionSafePointId`；旧调用的幂等重试不会通过 Branch 的“最新状态”猜测原提交结果。

Provider continuation 只作为可选物理优化句柄保存；Revision ancestry 才是领域事实。当前采用保守规则：仅当同一 Branch 的当前 cursor 精确等于某个已完成 ModelCall 的 `outputContextRevisionId` 时才复用。Compaction、Reminder expiry、Steer、Tool Result binding 和其他 revision 改写都会使 continuation 失效。没有 continuation 或 KV cache 时，Renderer 重新物化完整输入，逻辑语义不变。

Provider 抛错时，convenience path 会把 started ModelCall 标成 `failed`，AbortSignal 导致的中止标成 `cancelled`，并持久化 `cancellationReason`；在没有输出提交的前提下保持 cursor、把 Branch 恢复为 `ready-for-model`。`cancelRun` 同样保存 Run 原因，并把同一事务内取消的 active ModelCall 记录为相同原因。非 cancelled ModelCall/Run 的该字段必须为 `null`。`recoverInterruptedExecutions()` 由打开持久化 Store 的调用方显式执行；它用 `INTERRUPTED_BY_RESTART` 修复进程退出遗留的 started/model-streaming 对。构造函数不会发起隐藏的异步恢复。

## Revision 与 Block

Block 是进入上下文的最小不可变语义单元。Revision 是有序 Block ID 完整快照，同一 Block ID 在一个 Revision 中只能出现一次。操作使用 Block ID anchor/range，而不是持久化数组下标。第一版保存完整数组是刻意选择：它让语义、审计和测试保持直接，不提前引入 rope、patch chain 或数据库闭包表。

`ContextEditor` 是所有 revision 变换的唯一入口。每个操作都在事务候选副本上创建 Block 和 Revision，再统一交给 `ContextValidator`；验证或持久化失败时，候选副本不会成为当前 Store。Editor 不会偷偷移动 Execution Branch cursor，cursor 推进由 `RunExecutor` 明确完成。Steer/Reminder 使用接收现有 `ContextStoreTx` 的 scoped mutation API；它们不发起嵌套 transaction，Executor 必须在同一个外层 transaction 中提交 intervention 状态和 Branch cursor。

Compaction 是受限 replace。它创建 `HistoricalSummaryBlock`，精确保存 `coveredBlockIds`、source Revision 和可选 generator ModelCall。system/developer instruction 不可覆盖，以避免把用户历史经 summary 意外提升为高权威规则。Generic Renderer 将 summary 渲染成带固定边界的低权威 user 历史材料，原 Revision、原 Blocks 和 Turn tree 保持不变。

## Tool Observation 与探索

`ToolObservation` 表达工具实际观察到的内容；`ToolResultBlock` 表达把该 Observation 绑定到某个具体 Tool Call/Execution Branch。两者分离，才能安全复用来自另一 trace 的真实结果，又不复制 observation content。

非 synthetic Observation 的 fingerprint 由 tool name、canonical arguments、tool revision 和可选 environment identity 计算。Canonical JSON 会递归排序 object keys，因此 `{a: 1, b: 2}` 与 `{b: 2, a: 1}` 兼容。不匹配结果返回 `OBSERVATION_MISMATCH`；只有调用方明确创建的 synthetic Observation 可以表达反事实结果。

`branchWithToolObservation` 先验证兼容性，再从 source Branch 当前的 Tool Call Context 创建 child Execution Branch和 child Revision。source cursor 不变。多个 child 共享相同的逻辑前缀，各自只含一个对应 Tool Result，最后由 `selectExecutionBranch` 显式选择；未选分支不会删除。

## Reminder 与 Steer

当前完整支持 `before-next-model-call`、`after-tool-result`、`after-compaction` trigger 与 `one-model-call`、`sticky` lifetime；`every-model-calls`、`until-acknowledged` 和 `run-branch` 会返回明确的 `UNSUPPORTED_OPERATION`。

当前 Run-level Reminder 表示一条 Run 范围的单次调度记录，而不是逐 Branch activation：第一个满足 trigger 的 Branch 消费它；sticky 只沿被注入 Branch 的 Context 后继传播，不会自动注入已经存在的 sibling Branch。真正的 `scope: branch | run` 和逐 Branch 激活状态仍是后续设计。

Due Reminder 在写 transaction 内重新计算，并按 system authority、developer authority、createdAt、ID 稳定排序。Blocks 依该顺序分配；相同 placement 的 Reminder 在一次 insert 中成组写入，避免连续 before/slot 插入导致顺序反转。每次注入生成 `ReminderDelivery`，记录插入 Revision、消费 ModelCall、ordinal 和 expiry Revision。Reminder 的 scheduled→active、deliveryCount、Block/Revision/Delivery 和 Branch cursor 是一次原子提交；adapter 写失败时全部保持原状，下一安全点可重试。

一次性 Reminder 的路径是：

```text
Cbase → Cinjected (ModelCall input) → Coutput → Cexpired (Branch cursor)
```

独立 expiry Revision 是正确性要求：ModelCall 必须继续指向它确实见过 Reminder 的 Revision，而后继调用不能继承一次性注入。Sticky Reminder 不生成 expiry，因而保留在后继 Context。

Steer 可以随时入队，但 streaming 或 tool-running 期间不改 Context。模型完整输出后会建立 Safe Point：如果输出没有 Tool Call，Steer 在该点插入；如果 Tool Call 尚未开始，Runtime 为每个 Call 创建 synthetic cancelled Observation 和 Tool Result，先闭合 provider tool protocol，再建立 after-tool-result Safe Point 并插入 Steer；如果工具已经开始，Runtime 等真实结果提交后再应用。queued→applied、单个 Steer Block、Revision 和 Branch cursor 在同一个 Store transaction 中完成；任何校验/CAS/adapter 写失败都会整体回滚，重复安全点处理不会插入第二份。

## 模块映射

- `src/context/model`：不可变领域结构和判别联合。
- `src/context/revision`：anchor/range、Editor、Validator。
- `src/context/runtime`：状态机、Safe Point、Reminder/Steer 调度和 Run 推进。
- `src/context/tool`：canonical fingerprint 与 Observation 服务。
- `src/context/provider`：provider-neutral 消息、Renderer、端口和 scripted fake。
- `src/context/store`：事务 port、copy-on-commit 内存实现、原子 JSON adapter。
- `src/context/facade`：调用方主要使用的 `ContextEngine` 编排门面。

当前仓库开始时为空，因此没有需要映射或兼容的既有 conversation/session/provider 命名。

## 持久化和并发边界

`InMemoryContextStore` 串行 transaction，每次在隔离副本上运行，引用完整性校验和 adapter 持久化成功后才交换当前快照。`JsonContextStore` 在这个机制上先写同目录临时文件，再原子 rename；文件带 `schemaVersion: 2`，打开时验证 collection 形状与跨实体引用。v1 snapshot 会显式补齐 cancellation reason：旧 cancelled 实体使用固定的“原因不可用”值，其他实体为 `null`。它只保证单进程串行语义，不提供分布式锁或多进程冲突协调。

单个高层 Branch 操作可能跨越多个 transaction，因此 Runtime 另有单进程、按 Branch ID 的 Promise-tail coordinator。prepare 阶段和最终 commit/fail 分别持锁，Provider 网络等待不持锁，所以 streaming 期间仍可立即 queue Steer。最终 cursor/state 更新同时比较 expected Context Revision 和 expected state；冲突可以留下不可达的 immutable Revision，但不能覆盖另一操作已提交的 Branch 推进。

`compactBranch()` 返回 Compaction 本身的 Revision、所有 after-compaction Reminder 处理后的最终 Branch/current Revision，以及本次 delivery IDs。调用方不应假定 Compaction Revision 必然就是最终 cursor。

Branch completion、Branch failure、Run cancellation 和 selection 是不同操作。`completeBranch` 只终结闭合 Tool protocol 的 Branch；如果它已被选择，同一事务也把 Run 终结为 completed。`failBranch` 对 selected Branch 同理。running/paused Run 选择 completed/failed Branch 会在同一事务进入对应终态，选择非终态 Branch 则保持 active。completed Run 必须选择属于自己的 completed Branch；failed Run 若有选择，该 Branch 必须 failed。completed、failed、cancelled Run 的选择冻结，同 ID 重复选择幂等。`cancelRun` 会取消仍在 streaming 的 ModelCall，并使 Run 拒绝后续 Branch 执行或换选。
