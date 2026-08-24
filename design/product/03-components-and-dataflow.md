# 03. 组件清单与数据流

## 3.1 组件数量

按“必须有独立契约、可分别测试”的标准，共 **17 个逻辑组件**。这不表示需要 17 个服务。物理部署可以只有：

```text
learning-app
agent-worker
model-gateway
SQLite / object storage
```

## 3.2 数据进入层

### 1. Source Gateway

接入电子作业、题库、随记、会话和手工操作，统一为 RawInput。

### 2. Preprocessor

OCR、切题、去重、归一、来源绑定、初步结构提取。LLM 标签只能作为候选，不直接修改长期状态。

### 3. Evidence Ledger

不可变地记录作答、反馈、模型输出、修正和因果链，是系统 source of truth。

## 3.3 世界模型层

### 4. Domain Model

维护能力图谱、题目结构、专题结构、真实考点与教材/学校模块的映射。

### 5. Objective World Materializer

从事件与已接受 claim 生成版本化客观世界快照：

```ts
interface WorldSnapshot {
  generation: number
  schoolAgenda: SchoolAgenda
  acceptedClaims: Claim[]
  activeAssignments: Assignment[]
  problemCatalogVersion: string
  generatedAt: string
}
```

运行任务固定读取某个 generation，不能混用新旧快照。

### 6. Learner State Projector

从 evidence 投影 mastery facets、active misconceptions、待复测项和未解决问题。

### 7. Methodology Registry

保存模型自身如何诊断、讲解、选题、处理冲突和理解用户的程序性知识，包括 prompt/skill revision。它不保存当前学校进度等易变事实。

## 3.4 访问与上下文层

### 8. Retrieval Engine

至少分三个索引域：

```text
source index       原题、教材、作业、随记
world index        accepted claims、学习状态、学校进度
methodology index  解题方法、辅导策略、个性化行为模型
```

推荐流程：硬过滤 → 图扩展 → FTS → embedding recall → rerank。

### 9. Context Compiler

编译：

```text
固定基础协议
+ 当前客观世界切片
+ 当前 learner state
+ 当前任务所需方法论
+ 当前原始材料
```

并检查 token budget、版本、依赖、重复和权限。

## 3.5 意图与执行层

### 10. Intent Analyzer

分析多个可能意图、scope、时效、支持/反对证据和缺失变量，不直接行动。

### 11. Intent Resolver

将假设、当前指令、standing order、权限和状态编译为 ResolvedIntent。

### 12. Workflow Executor

承载 Tutor、Diagnostician、Practice Curator、Topic Compiler、Note Triage、Review Session 等可单测工作流。

## 3.6 评测与演化层

### 13. Evaluation Harness

对候选 world/prompt/methodology 做隔离 trial、hidden eval 和非回归检查。

### 14. Conflict Resolver

区分 global correction、temporal transition、scope refinement、exception、noise、fixture under-specification 和 evaluator drift。

### 15. Consistency Maintainer

维护内容语义自洽：claim 冲突、事实过期、provenance、专题依赖、stale writer、部分 Dream 产物等。

### 16. Expression Simplifier

在行为不回归前提下压缩 system prompt、方法论、user model 和重复规则。它不决定事实真假。

## 3.7 控制层

### 17. Control Plane

提供：

- event trigger；
- scheduled job；
- standing order；
- lease 与幂等；
- generation CAS；
- token/step/wall-time budget；
- proposal/approve/reject；
- canary 与 rollback；
- trace、成本和 incident。

## 3.8 完整数据流

```text
Source Gateway
→ Preprocessor
→ Evidence Ledger
→ Domain Model / Objective Materializer / Learner Projector

用户请求
→ Retrieval
→ Context Compiler
→ Intent Analyzer
→ Intent Resolver
→ Workflow Executor
→ 新 Evidence

运行历史
→ Evaluation Harness
→ Conflict Resolver
→ Consistency Maintainer
→ Expression Simplifier
→ 更新 Domain/World/Methodology 的候选版本

Control Plane 约束整个过程
```

## 3.9 哪些地方应该用 LLM

| 类型 | 组件 |
|---|---|
| 确定性为主 | Ledger、Materializer、版本、权限、CAS、调度 |
| LLM 提议 + 确定性校验 | Preprocessor、Domain Model、Learner Projector、Retrieval rerank |
| LLM 推理为主 | Intent Analyzer、Executor、Conflict Resolver、Simplifier |
| LLM 互评但需外部结果 | Evaluation Harness、Consistency Maintainer |

## 3.10 三条不能破坏的边界

```text
Evidence ≠ Materialized State
Objective World ≠ Methodology
Consistency Maintenance ≠ Expression Simplification
```

