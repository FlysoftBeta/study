# 02. 世界模型、考点模型与学习者状态

## 2.1 总原则

长期记忆不能等于全部历史。建议区分：

- **工作记忆**：当前编译出来的上下文；
- **情景记忆**：会话、每日记录、原始轨迹；
- **语义核心**：经过治理的 claim、用户模型和专题结构；
- **程序性记忆**：方法论、skill、system prompt revision；
- **前瞻记忆**：目标、standing order、待办、定时任务。

Context 是状态的投影，不是历史本身。

## 2.2 按能力而不是教材知识点建模

普通目录：

```text
圆锥曲线 → 椭圆 → 双曲线 → 抛物线
```

更有价值的能力节点：

```text
识别二次曲线中的对称结构
利用韦达定理保留目标需要的对称量
从动点条件中寻找可消去的自由变量
判断定点结论是否依赖退化情形
识别同一代数结构在不同几何包装中的出现
```

建议结构：

```ts
interface Competency {
  id: string
  subject: string
  statement: string
  recognitionCues: string[]
  invariants: string[]
  transformations: string[]
  prerequisites: string[]
  confusableWith: string[]
  boundaryCases: string[]
  examForms: string[]
  evidenceRequirements: EvidenceRule[]
}
```

边类型：

- `requires`；
- `often_confused_with`；
- `same_invariant_as`；
- `generalizes_to`；
- `is_special_case_of`；
- `can_be_contrasted_with`。

教材章节、学校模块和题库标签只是多个索引，不是 ontology 本体。

## 2.3 掌握度不能压成一个数字

“82% 掌握”无法区分真正的失败原因。建议至少分为：

| 维度 | 含义 |
|---|---|
| recognition | 能否识别应该调用什么模型 |
| conceptual | 能否解释为什么成立 |
| procedural | 能否稳定完成执行步骤 |
| discrimination | 能否区分相似但不适用的模型 |
| transfer | 表面变化后是否仍能迁移 |
| fluency | 时间压力下是否能完成 |

每个维度不是让 LLM 随口打分，而是保存证据状态：

```ts
interface CompetencyFacetState {
  estimate: number
  calibrationBand: string
  evidenceCount: number
  lastObservedAt: string
  supportingEvidenceIds: string[]
  contradictoryEvidenceIds: string[]
}
```

初期使用可解释的 reducer，不急于采用数据量要求更高的黑盒 Knowledge Tracing。

## 2.4 Evidence Ledger

```ts
interface EvidenceEvent {
  id: string
  type: string
  source: "user" | "school" | "model" | "system"
  occurredAt: string
  recordedAt: string
  scope: Scope
  payload: unknown
  sourceEventIds: string[]
}
```

重要原则：

- 作答事实不可覆盖；
- 后续发现标签错误，应追加纠正事件；
- 学习状态由事件重算；
- 模型总结不能为另一个模型总结提供独立证据；
- 原始 observation 与 inferred claim 分开。

## 2.5 错误归因

至少使用以下可操作类别：

- knowledge gap；
- recognition failure；
- modeling failure；
- boundary-condition failure；
- procedural/execution failure；
- algebra/calculation failure；
- expression failure；
- timing/attention failure。

诊断器只能提出候选归因，并说明还需要什么证据。一次做错不能直接晋升为稳定弱点。

## 2.6 个性化解释模型

不保存“喜欢详细解释”这类空泛标签，而保存可被证伪的策略：

```ts
interface ExplanationPreference {
  scope: "global" | "math" | "physics" | string
  strategy:
    | "start-from-invariant"
    | "derive-from-primitives"
    | "contrast-near-misses"
    | "state-machine"
    | "concrete-before-symbolic"
  supportingSessions: string[]
  counterEvidence: string[]
  status: "tentative" | "active" | "superseded"
}
```

可作为初始假设但必须允许推翻的偏好包括：

- 先确定对象、状态和不变量；
- 从简单 primitive 组合，而不是背复合套路；
- 明确适用条件与退化情形；
- 使用相邻错误模型作对照；
- 解释为什么某种表示能减少自由度。

## 2.7 每次对话的 LearningContext

```ts
interface LearningContext {
  schoolModule: SchoolModule
  currentGoal?: Goal
  relevantCompetencies: CompetencyState[]
  recentEvidence: EvidenceEvent[]
  activeMisconceptions: Hypothesis[]
  explanationPreferences: ExplanationPreference[]
  unresolvedNotes: Note[]
  activeIntents: Intent[]
}
```

组装顺序：

1. 当前题目、学校模块和用户意图给出硬范围；
2. 从能力图谱取相关节点及有限依赖；
3. 加入近期证据和未解决误解；
4. 加入本次任务相关的方法论；
5. 最后才用混合检索补充材料。

## 2.8 随记的治理

随记流程：

```text
Capture → Triage → Promote
```

例如：

```text
“圆锥曲线定点题似乎都是在消自由度。”
```

系统只先保存原文和上下文，再产生候选：

```yaml
type: insight
candidate_claim: 定点问题常要求证明目标量与自由参数无关
links:
  - eliminate_degrees_of_freedom
  - symmetric_polynomials
status: tentative
needs:
  - 支持例
  - 不适用反例
```

随记可能被：

- 保留为临时想法；
- 变成待验证假设；
- 链接到已有节点；
- 经过验证后提升为长期 claim。

## 2.9 举一反三与选题

题目不能只保存题面 embedding，还应保存：

```ts
interface ProblemFeatures {
  surface: string[]
  targetCompetencies: string[]
  structureFingerprint: string[]
  representation: string[]
  traps: string[]
  solutionPaths: string[]
  compositionDepth: number
}
```

迁移阶梯：

1. 换表面，不换结构；
2. 相似表面，不同结构；
3. 删除明显提示，要求自行识别；
4. 与另一个结构组合；
5. 边界条件或反例。

候选排序因素：

```text
学校当前相关性
× 当前证据缺口
× 题目质量
× 目标迁移距离
× 新颖性
÷ 预计耗时
```

最终应使用约束选择，而不是只取最高分。例如一次练习必须含近迁移、contrast pair、远迁移，并避免题面连续重复。

