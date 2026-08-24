# 08. 技术落地与实施路线

## 8.1 建议部署形态

```text
learning-app
├── API / UI
├── SQLite
├── deterministic reducers
├── retrieval
└── context compiler

agent-worker
├── intent
├── tutor
├── evaluator
├── dream
└── simplifier

model-gateway
├── provider adapters
├── trail router
├── prompt cache metadata
└── usage tracing / budgets
```

## 8.2 客户端

考虑学校内高频使用及旧 Android/WebView 环境：

- SPA 可使用 SolidJS 等细粒度响应式框架；
- Android native shell；
- Kotlin 暴露窄 RPC，不让页面直接操作任意 SQL；
- Native SQLite 保存事件、缓存、随记和同步队列；
- WorkManager 只处理可靠同步和轻任务；
- 离线时仍可做题、看专题、写随记和记录证据。

避免重新依赖脆弱的 IndexedDB 大 Blob 作为核心状态源。

## 8.3 服务端

- 单体 control plane；
- SQLite WAL；
- 单独 worker 运行模型 job；
- 附件进入对象存储；
- FTS5 + embedding 做候选召回；
- typed edge、claim、evidence 和 learner state 使用普通关系数据；
- 模型请求固定记录 provider、model、prompt、world generation 和 token usage。

不急于引入图数据库、向量数据库集群、消息队列或多 Agent 框架。

## 8.4 最小接口

```ts
recordEvent(event)
assembleContext(intent)
diagnoseAttempt(attemptId)
selectPractice(target, constraints)
proposeMutation(scope, evidence)
reviewProposal(proposalId, decision)
compileTopic(topicId)
runConsolidation(range)
checkpointTrail(trailId)
```

## 8.5 Phase 1：每天能用

实现：

- School Module；
- 随记；
- 作答事件；
- 一个数学或物理模块的能力图谱；
- LearningContext；
- Tutor；
- 真实题库选题；
- 最小 proposal 页面；
- 基础成本 trace。

此阶段不做 Dream 和自动 prompt 搜索。

## 8.6 Phase 2：个人学习模型

加入：

- 多维能力状态；
- 错误诊断；
- explanation profile；
- 迁移阶梯；
- 延迟复测；
- 状态预测与实际结果校准；
- Intent Analyzer/Resolver 明确分层。

## 8.7 Phase 3：专题编译

加入：

- typed claims；
- provenance；
- 作者、模型、题型专题；
- Markdown/PDF 编译；
- contradiction/freshness lint；
- world generation 和依赖追踪。

## 8.8 Phase 4：评测与受治理演化

加入：

- standing orders；
- durable jobs；
- event triggers；
- Evaluation Harness；
- Conflict Resolver；
- candidate snapshot；
- generation CAS；
- canary、rollback 和审计；
- Expression Simplifier。

## 8.9 Phase 5：Prompt trial-and-error

前提：已经积累足够真实失败案例和有鉴别力的 eval。

流程：

```text
当前 prompt
→ 少量有界变异
→ 受影响 scope 的小评测
→ successive halving
→ 冻结 holdout
→ canary trail
→ 晋升或回滚
```

局部修补积累过多时，进行周期性从头重合成，以避免 prompt 变成 compatibility 补丁堆。

## 8.10 前台与后台预算隔离

必须分别配置：

- `foreground_learning_budget`；
- `ingestion_budget`；
- `topic_compilation_budget`；
- `evaluation_budget`；
- `prompt_optimization_budget`。

后台额度耗尽不能影响当天正常学习。

## 8.11 评价指标

不要只看消息数或用户主观“好不好”。建议：

- 每次对话需要重复背景的比例；
- 能力/错误标签被用户接受或修正的比例；
- 近迁移和延迟远迁移表现；
- practice set 命中率；
- learner state 对后续表现的校准；
- 专题 claim 的冲突/过期率；
- Prompt revision 的非回归率；
- 平均每个大型 trail 的 token 和人民币成本；
- 前台 p50/p90 延迟；
- 后台 cost amplification ratio。

## 8.12 最重要的工程纪律

- 先定契约，再拆 workflow；
- 代码没有落地前，不假设 cases 已经被设计完整；
- 模型只能组合受限 primitive；
- 不让 LLM 承担可以由确定性状态机完成的工作；
- 每个派生结果可重建；
- 每个高影响修改可回滚；
- 每个评测 fixture 保存完整历史状态；
- 每个 trail 固定 AgentRevision；
- 每个后台任务有 mutation、step、time 和 token budget。

