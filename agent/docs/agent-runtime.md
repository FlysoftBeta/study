# Agent Runtime

Agent Runtime 是 Context Engine 之上的单进程过程编排器。Context Engine 继续保存 Turn、Run、Execution Branch、ModelCall、Tool Observation、Context Revision、Reminder、Steer 与 Compaction，并且是这些领域事实的唯一写入口。Agent Runtime 不保存第二份 Branch 状态，不维护 messages 数组，也不直接读取或修改 ContextStore；它在每一步通过 `ContextEngine` facade 重新读取 Branch，然后只调用一个公开推进 API。

`AgentRuntime.runBranch()` 接受一个已经由 `ContextEngine.startRun()` 创建的 Branch。一次 invocation 持有该 Branch 的进程内 driver lease，依次调用非流式 Provider、顺序执行 Tool Calls，并在每次模型输出或 Tool Result 提交后重新读取 Branch。完成 Branch 不会选择它，也不会选择 Run；选择仍是调用方的独立决定。

## 状态驱动循环

Runtime 对 Branch state 的映射如下。表中的“继续模型”仍会先检查本次 invocation 的预算。

| Branch state             | Runtime 行为                                                                                       |
| ------------------------ | -------------------------------------------------------------------------------------------------- |
| `ready-for-model`        | `prepareModelCall()`，发出带持久化 ID 的 started 事件，再由 `runPreparedModelCall()` 调用 Provider |
| `model-output-committed` | 已持久化无 Tool 的最终输出；Runtime 不调用 Provider，直接完成 Branch                               |
| `tool-result-committed`  | 调用模型，使其看到刚提交的 Tool Result                                                             |
| `tool-pending`           | 选择当前 `callIds` 的第一个，检查预算，然后执行并提交；之后重新读取 Branch                         |
| `tool-running`           | 从当前 Context 精确找回 Call，以相同 idempotency key 恢复 read-only/idempotent Tool，再提交结果    |
| `model-streaming`        | 返回不可直接恢复的 `interrupted`；调用方必须先执行显式 `recoverInterruptedExecutions()`            |
| `paused`                 | 返回可恢复的 `interrupted`                                                                         |
| `completed` / `failed`   | 返回 `already-terminal`                                                                            |

一次 prepared ModelCall 返回后，Runtime 重新读取 Branch，而不依赖当前 invocation 的临时判断。无 Tool 输出持久化为 `model-output-committed`，因此即使进程在 `completeBranch()` 前退出，重启后也只会直接完成，不会生成第二份回答。若 Provider 等待期间到达 Steer，Context Engine 在 output Safe Point 应用它时会把 Branch 持久化为 `ready-for-model`；重启后的 Runtime 因而会再次调用模型，让下一次输入看到 Steer。若模型原本请求了 Tool，queued Steer 会先用 synthetic cancelled Results 闭合 Call，再把 `tool-result-committed` 转为 `ready-for-model`。

Context Engine 自身的 Branch operation coordinator 只串行化一次高层领域操作，Provider 网络等待不持锁，所以外部调用方仍可在等待期间 `queueSteer()`。Agent Runtime 的 `AgentRunCoordinator` 有不同目的：它让一个 Runtime driver lease 覆盖整个 Provider/Tool 等待期，阻止同一进程内第二个 loop 重复驱动同一 Branch。默认 coordinator 由使用同一个 `ContextEngine` 的 Runtime 实例共享；冲突立即返回 `already-running`，不会排队。它不是多进程 lease，也不让 JSON Store 获得分布式安全性。

## Tool 执行与恢复

`ToolRegistry` 只按 `(name, revision)` 精确解析。没有“最新 revision”回退，重复注册同一精确身份会抛出带 `TOOL_REGISTRATION_CONFLICT` code 的结构化错误。`list()` 只暴露描述信息，不暴露可执行函数。

执行 pending Call 的顺序是：从 Branch 当前 Revision 精确读取 `ToolCallBlock`，`startTool()`，精确解析并执行 Tool，`recordToolObservation()`，最后 `commitToolObservation()`。每次提交后 Runtime 丢弃旧 Branch 读值并重新读取，因此 Context Engine 在安全点应用的 Steer 可以取消尚未开始的剩余 Call。

Tool 实现只获得 arguments、Run/Branch/Call ID、AbortSignal 和确定性的 idempotency key。这个 key 由 Run ID、Branch ID 和 Call ID 共同编码，同一个 persisted `tool-running` Call 在恢复时得到相同 key。Tool Call 的 `environmentIdentity` 不传给 Tool 实现，但会原样传入 Observation 记录并参与 Context Engine 的 request fingerprint，因而不会在绑定时丢失环境身份。

第一版类型只允许 `retryMode: "read-only" | "idempotent"`，Registry 在运行时也拒绝其他值。进程可能在外部动作完成后、Observation 提交前退出；恢复 `tool-running` 因而可能重复调用工具。真正不可幂等的外部动作需要未来的 Tool Execution Journal、持久化 execution claim 与对账协议，本版本明确不支持。

未知 Tool 或不支持的 revision 会产生 synthetic error Observation 并闭合 Call，模型可以看到 `TOOL_UNAVAILABLE` 后改正。真实 Tool 返回 error 或抛异常时，Observation 使用 `provenance.kind: "executed"`；Error 只规范化为稳定的 `name`、`message` 和可选 `code`，不会保存 Error 实例、stack、额外对象或循环引用。不可 JSON 安全序列化的成功结果也会被转成 error Observation，避免因结果形状把 Branch 永久留在 `tool-running`。

Tool error 与 Provider error 的循环语义不同。Tool error 是模型需要推理的观察结果，所以进入 Context，闭合协议并继续模型循环。Provider error 没有产生可提交的模型输出；`ContextEngine.runModelCall()` 已把 ModelCall 标为 failed/cancelled 并在可能时恢复 Branch cursor，因此 Runtime 返回 `interrupted`，默认不自动重试。Provider 正常返回的值还会经过运行时 ModelOutput 验证；非法结构以 `INVALID_PROVIDER_OUTPUT` 终结该 ModelCall 并恢复 `ready-for-model`。重试次数、退避和 Provider failover 属于未来的上层 policy。

## 预算、取消与事件

默认预算为 16 次模型调用、32 次 Tool 调用和 10 分钟。计数只属于本次 `runBranch()` invocation，不写入 Context，也不冒充 Run 的永久累计值。每个新操作开始前用注入的 `Clock` 检查预算。耗尽时返回 `budget-exhausted`，不 fail、不 complete、也不为记录预算而推进 Branch；下一次 invocation 可以从 `ready-for-model`、`tool-pending` 或其他安全状态继续。

在模型调用前已经 aborted 的 signal 不会启动 ModelCall。在 Provider 等待期间 abort 时，Context Engine 终结 started ModelCall 并恢复 Branch，Runtime 返回 `cancelled`。pending Tool 前 abort 不启动该 Tool；Tool 执行中明确返回 cancelled、抛出 `AbortError`，或 signal 已 aborted 时，Runtime 先提交 cancelled Observation 闭合 Call，再返回 `cancelled`，不会自动开始下一次模型调用。若 Provider 忽略 signal 并成功提交完整输出，Runtime 在下一领域操作前停止，已提交输出保留为可审计的恢复边界。

可选 `AgentRuntimeEventSink` 接收 runtime/model/tool/budget/branch 生命周期事件。事件携带 Run、Branch、timestamp，以及可取得时的 ModelCall、Call 或 Observation ID。sink 是旁观者：它的异常会被忽略，事件不会进入模型 Context，回调返回值也不决定 Branch state。

## 错误返回与 Promise rejection

有意的停止边界通过 `AgentRunResult` 判别联合返回：`completed`、`cancelled`、`budget-exhausted`、`interrupted`、`already-terminal` 和 `already-running`。Provider failure 和 `ContextEngineError` 领域冲突返回 `interrupted`，并用 `resumable` 告诉调用方当前 Branch 是否可以直接再次运行。Tool 业务错误不会成为 `interrupted`，而是进入 Context 后继续。

Runtime 不用一个总 catch 把所有异常字符串化。编程错误、损坏的不变量以及 ContextStore adapter 的不可恢复 I/O/持久化错误会 reject `runBranch()` Promise。此时调用方应检查 Store，必要时重开并执行 Context Engine 的显式 recovery；Runtime 不假装一次未知的持久化失败已经安全恢复。

## 当前范围外

本版本没有 streaming delta 持久化、自动 Compaction、Provider 自动重试、不可幂等副作用 Tool、权限审批、Tool Execution Journal、多进程 lease、分布式队列、scheduler、插件市场、SQLite、HTTP Server 或 UI。`JsonContextStore` 和 Runtime driver coordinator 都只声明单进程边界。Runtime 也不会自动选择 Run/Branch，或把事件、预算结果和自己的缓存写回 Context。
