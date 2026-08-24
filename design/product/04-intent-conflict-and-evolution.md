# 04. 意图、冲突治理与压缩世界模型

## 4.1 基于评测的压缩世界模型

核心方法论：

> 通过基于评估的 trial-and-error 持续优化 system prompt；被测试的执行上下文不知道自己正在被微调，也看不到评测标准、历史反馈和其他候选，直到行为通过评测。

这不是“阅读历史后定向改写个人简介”，而是：

- system prompt 是待合成程序；
- 历史交互是规格来源；
- evaluator 是测试；
- 错误行为是反例；
- optimizer 是黑盒搜索或 CEGIS；
- 最终 prompt 是行为上通过测试的压缩模型。

信息隔离避免执行器直接迎合测试。但外层 optimizer 仍可能对 eval 分布过拟合，因此必须：

- 使用冻结 holdout；
- 使用反事实和对照案例；
- 构造鉴别实验；
- 保留 prompt 长度/复杂度惩罚；
- 检查跨模型与跨版本稳定性；
- 使用真实后续学习结果验证。

最终得到的首先是“评测等价模型”，不保证是唯一真实理论。若两个内部模型在所有现有 eval 上行为相同，系统不能声称已经区分它们。

## 4.2 哪些内容适合压缩进 prompt

| 信息 | 位置 | 是否用 trial-and-error 压缩 |
|---|---|---|
| 当前学校进度 | 结构化客观状态 | 否 |
| 最近错题 | 不可变事件 | 否 |
| 当前能力表现 | Evidence reducer | 否 |
| 题目—考点关系 | 带证据 Domain Model | 通常否 |
| 学习者怎样理解问题 | 模型特定压缩 prompt | 是 |
| Tutor 如何诊断与解释 | Methodology / prompt | 是 |
| 哪些交互行为有效 | Methodology / prompt | 是 |
| 当前短期目标 | Session context | 否 |

数据库负责“发生了什么”，压缩 prompt 负责“面对这种世界怎样思考和行动”。

## 4.3 意图分析、决议与实现必须分离

```text
观察事实
→ Intent Analyzer：有哪些可能目标
→ Intent Resolver：当前采用哪个目标
→ Executor：怎样满足已经确定的目标
```

### Intent Analyzer

认识论职责：允许多个假设、冲突、不确定性和缺失变量。

```ts
interface IntentHypothesis {
  proposition: string
  scope: Scope
  validFrom?: string
  validUntil?: string
  evidenceIds: string[]
  alternatives: string[]
  status:
    | "directly-established"
    | "best-explanation"
    | "scope-sensitive"
    | "underdetermined"
    | "contradicted"
}
```

### Intent Resolver

把信念编译为操作 contract：

```ts
interface ResolvedIntent {
  objective: string
  mode: "quick" | "derive" | "diagnose" | "practice"
  scope: Scope
  constraints: string[]
  priorities: string[]
  completionCriteria: string[]
}
```

### Executor

只接收 ResolvedIntent，不得重新解释意图来为自己的输出辩护。否则会产生循环：

```text
我输出了详细解释
→ 所以用户大概想要详细解释
→ 所以我的输出是正确的
```

应分别评测：

- 意图识别是否正确；
- 决议是否正确处理 scope、权限和时效；
- 执行是否服从 contract；
- 端到端学习结果是否改善。

## 4.4 新旧冲突不是 latest wins

新旧冲突的候选解释：

```ts
type ConflictKind =
  | "no-real-conflict"
  | "fixture-under-specified"
  | "scope-refinement"
  | "exception"
  | "temporal-transition"
  | "global-correction"
  | "reward-change"
  | "observation-noise"
  | "evaluator-drift"
  | "implementation-regression"
  | "underdetermined"
```

例如旧结论“偏好从 primitive 推导”，新观察“这题直接给结论”，可能表示：

- 长期偏好整体改变；
- 已掌握内容希望简短；
- 明确 quick intent 时希望简短；
- 单次偶然反馈。

最常见的正确结果不是覆盖旧规则，而是发现缺少 `mastery` 或 `interactionMode` 这样的条件变量。

## 4.5 Fixture 必须包含完整状态

错误 fixture：

```json
{
  "input": "怎么做这道题？",
  "expected": "详细推导"
}
```

更合理的 fixture：

```ts
interface EvalFixture {
  request: string
  learnerState: {
    mastery: string
    recentAttempts: string[]
    currentGoal: string
  }
  interactionState: {
    requestedMode?: "quick" | "explain" | "diagnose"
    availableTime?: string
    previousExplanation?: string
  }
  schoolContext: {
    currentModule: string
  }
  expectedProperties: string[]
  forbiddenProperties: string[]
}
```

同一个新 prompt 重放历史时，应读取历史时刻的 learner state，而不是当前状态。

## 4.6 不使用模型自报 confidence

以下都不可靠：

- `confidence: 0.82`；
- supportive words 更多；
- 论据数量更多；
- 更长的 reasoning；
- 更肯定的语言。

一条简单、决定性证据可以胜过大量间接论述。应分析 evidence 与 hypothesis 的关系：

```ts
type EvidenceRelation =
  | "predicted"
  | "compatible"
  | "unexpected"
  | "contradicted"
  | "out-of-scope"
  | "unknown"
```

“与假设不冲突”不等于“被假设预测”。

## 4.7 最小充分解释

比较假设时可使用 MDL 直觉：

\[
L(H,E)=L(H)+L(E\mid H)
\]

- \(L(H)\)：规则本身复杂度；
- \(L(E\mid H)\)：为了兼容证据所需的例外与补丁。

在解释覆盖相同的情况下，选择：

- 附加条件更少；
- 例外更少；
- scope 更明确；
- 能作出更多鉴别性预测；

的假设。但简单性不能覆盖直接反证。

## 4.8 用鲁棒边界代替 confidence

更可操作的“信心”是：需要多大的证据或上下文变化才能推翻当前结论。

建议状态：

```ts
type HypothesisStatus =
  | "directly-established"
  | "robust"
  | "best-explanation"
  | "scope-sensitive"
  | "underdetermined"
  | "contradicted"
```

测试方式：

- 交换 A/B 顺序；
- 改写措辞；
- 删除偶然证据；
- 加入最强反例；
- 构造不同假设预测不同结果的 probe；
- 检查真实后续行为是否兑现预测。

## 4.9 双时间与非破坏性更新

```ts
interface BeliefRevision {
  proposition: string
  scope: Scope
  validFrom: string
  validTo?: string
  recordedAt: string
  status: "tentative" | "active" | "superseded" | "retracted"
  evidenceIds: string[]
}
```

- 当时正确、后来变化：`superseded`；
- 从一开始就是错误判断：`retracted`；
- 两者 scope 不同：都 active；
- 证据不足：保持 tentative/underdetermined。

## 4.10 Dream 的重新定义

普通 Dream：

```text
历史 → 总结 → 新 MEMORY.md
```

本项目的 Dream：

```text
历史产生新评测
→ 新评测挑战当前 prompt
→ 发现行为反例
→ 外层搜索候选 prompt
→ 隔离回放
→ 非回归验证
→ 晋升新版本
```

建议拆分：

- Memory Dream：整理事实与证据；
- Policy Dream：优化辅导策略；
- Model Dream：压缩对学习者认知方式的假设；
- Eval Dream：寻找当前 prompt 无法区分的情境。

输出必须是独立候选 snapshot，不能原地修改 live store。

