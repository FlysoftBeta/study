# 07. Trail 与模型绑定

## 7.1 关键修正

模型路由的最小单位不能是一次调用，而应是一个语义连续的 trail。

“便宜模型处理前几轮，关键推导换旗舰，然后再换回来”会破坏：

- 对前文重要性的隐含判断；
- 当前正在验证的假设；
- 已放弃但未完全写出的路径；
- 符号和术语的局部含义；
- system prompt 在特定模型上的行为语义；
- 通过 trial-and-error 得到的评测保证。

## 7.2 AgentRevision 是整体

```ts
interface AgentRevision {
  modelProvider: string
  modelId: string
  systemPromptRevision: string
  methodologyRevision: string
  toolContractRevision: string
  evalSuiteRevision: string
}
```

Trail 创建时固定：

```ts
interface Trail {
  id: string
  agentRevision: AgentRevision
  worldGeneration: number
  intentRevision: string
  startedAt: string
  status: "active" | "checkpointed" | "closed"
}
```

同一个 prompt 在模型 A 上通过 eval，不代表在模型 B 上仍成立：

\[
f_A(P,C)\neq f_B(P,C)
\]

所以 Methodology Registry 必须支持 model-specific revision。

## 7.3 哪些任务可以自由换模型

没有继承主 trail 隐含推理状态的任务：

- OCR 后处理；
- 切题和格式化；
- embedding；
- 检索候选；
- 批量去重；
- 静态 lint；
- 成本统计。

## 7.4 隔离专家调用

主模型遇到困难时，可以把强模型当成工具：

```text
主 Tutor trail
→ 生成封闭专家 contract
→ 强模型返回独立 artifact
→ 主 Tutor 验证并吸收
→ 主 trail 继续
```

这保持了主 trail 的单一策略连续性，但会增加：

- Contract 编译成本；
- 专家推理成本；
- 主模型理解成本；
- 一致性验证成本。

## 7.5 语义 checkpoint

真正切换模型必须在自然边界：

```text
完成当前子目标
→ 固化 accepted conclusions
→ 保存 unresolved branches
→ 生成 handoff snapshot
→ 关闭旧 trail
→ 新 AgentRevision 创建新 trail
```

```ts
interface TrailHandoff {
  objective: string
  resolvedIntent: ResolvedIntent
  acceptedFacts: ClaimRef[]
  learnerState: LearnerStateSlice
  establishedConclusions: string[]
  unresolvedQuestions: string[]
  rejectedApproaches: string[]
  notation: Record<string, string>
  sourceRefs: string[]
  requiredMethodology: string[]
  completionCriteria: string[]
}
```

Handoff 仍然会损失无法物化的隐含状态，因此不能被视为免费。

## 7.6 模型切换的经济条件

从 A 切到 B：

\[
SwitchValue=C_A(remaining)-[
C_B(remaining)+C_{handoff}+C_{revalidation}
+\mathbb{E}(L_{continuity})]
\]

只有存在自然 checkpoint、剩余 trail 足够长、价差足够大且连续性损失可接受时，切换才有意义。

## 7.7 Trail Router

路由发生在探讨开始前，根据：

- 学科；
- 题目结构；
- 预计推理深度；
- 多模态要求；
- learner state；
- 此模型在对应 eval scope 上的历史表现；
- 预计 trail 长度；
- 预算与延迟上限。

选择完整 AgentRevision，而非只选择 model ID。

如果不确定，宁可：

- 开始前使用轻量 classifier；
- 或选择较高一级；
- 或把问题先切成独立 diagnostic artifact；

也不要在主 reasoning chain 中频繁换模型。

## 7.8 成本含义

这会削弱“每一步都路由到最便宜模型”的理想化降本。真正有效的优化转为：

1. 同一模型内维持有界上下文；
2. 提高固定 prefix 缓存命中；
3. 减少无价值往返；
4. 独立子问题物化为 artifact；
5. 探讨完成后及时 checkpoint；
6. 开始前更准确地选择 AgentRevision；
7. 对每个模型分别优化 prompt；
8. 后台可使用其他模型，但不得污染主 trail。

