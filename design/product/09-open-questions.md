# 09. 尚未解决的问题与建议实验

## 9.1 “大型探讨”的真实分布

当前成本分析使用了 A/B/C 三种情景，但缺乏真实 trace。需要测量：

- 每科每天 trail 数；
- 每条 trail 的用户/模型轮数；
- 初始 context；
- 每步追加量；
- 输出与推理 token；
- trail 持续时间；
- 重开或 checkpoint 频率。

建议先以最简单 Tutor 跑 7～14 天，再模拟全年。

## 9.2 Context Compiler 是否能保持有界而不损失连续性

这是成本上最关键的未知量。实验：

- Full transcript；
- 最近若干轮 + structured state；
- 纯 structured checkpoint；
- 摘要 + 原始关键证据引用。

在相同 hidden eval 上比较质量、token、TTFT 和错误类型。

## 9.3 Prompt 世界模型是否真正可迁移

需要区分：

- 对历史案例的表面拟合；
- 对结构相同、题面变化的迁移；
- 对新学科的迁移；
- 对 learner state 变化的迁移；
- 对 base model 版本变化的鲁棒性。

## 9.4 如何构造高质量 evaluator

风险：

- 同一模型自我确认；
- 奖励啰嗦或格式；
- 把当前偏好扩大为长期偏好；
- 为了提高总分牺牲关键 invariant；
- evaluator 本身发生 drift。

建议：

- deterministic checks；
- 用户真实反馈；
- 后续迁移成绩；
- blind pairwise judge；
- 多模型交叉评测；
- 冻结 holdout；
- 关键能力单独 gate，不合成一个总分。

## 9.5 Conflict Resolver 是否过度保守

重点检查：

- 是否总输出 underdetermined；
- 是否总称 fixture 缺字段；
- 是否为了保留旧规则发明 scope；
- 是否能识别真正的 global correction；
- 是否会在明确用户指令下仍拒绝决议。

## 9.6 学习者状态 reducer 的形式

尚未决定：

- 规则式；
- Bayesian/Elo 风格；
- 可解释 Knowledge Tracing；
- 分科不同 reducer；
- 如何处理一次粗心与稳定弱点；
- 忘却和延迟复测怎样进入模型。

建议先采用 evidence-backed 规则和校准带，不追求精确概率。

## 9.7 题目结构标注质量

自动结构 fingerprint 可能把题面相似误判为结构相似。需要：

- 真实解法引用；
- 多路径表示；
- 人工纠正；
- 由迁移结果反向校准标签；
- 题目版本与来源管理。

## 9.8 Trail checkpoint 的信息损失

需要比较：

- 同模型连续 trail；
- 同模型 checkpoint 后重开；
- 跨模型 handoff；
- 隔离专家 artifact。

评价：符号一致性、未决问题保留、已拒绝路径复活率、重复解释和解决质量。

## 9.9 模型特定方法论 Registry

需要决定：

- 公共高层原则与模型特定实现如何分层；
- base model 升级时哪些 eval 必须重跑；
- 是否允许从 A 的 prompt 派生 B 的候选；
- 如何防止不同模型的经验互相污染；
- 每科是否需要独立 AgentRevision。

## 9.10 第一组建议实验

### 实验 A：有界上下文

对 20 条真实大型探讨，比较 full transcript 与 compiled context。

### 实验 B：意图分层

用同一批模糊请求比较：单模型端到端 vs Analyzer/Resolver/Executor 分离。

### 实验 C：冲突分类

构造全局纠错、时间变化、scope 细化、噪声各 10 个 fixture，检查 Conflict Resolver 是否混淆。

### 实验 D：Prompt 压缩

在冻结 eval 上比较原 prompt、人工简化、trial-and-error 简化，并记录搜索成本与未来 token 节省净值。

### 实验 E：Trail 模型切换

比较同模型连续、checkpoint 切换、专家子调用三种方案，量化连续性损失和成本。

## 9.11 当前最优先的三个实现对象

1. `CompetencyGraph` schema；
2. `Evidence → LearnerState` reducer；
3. `LearningContext` 确定性编译协议。

这三者稳定后，Tutor、专题、迁移选题和 Dream 才能共享同一个世界模型。否则越自主，只会越快产生互相矛盾的派生文档。

