# 高三个性化复习 Agent：对话设计档案

> 版本：2026-08-23 初始整理版  
> 状态：设计研究，不代表所有问题已经定案

本档案系统整理了围绕“高三个性化复习 Agent”的完整讨论。它不是聊天记录的机械拼接，而是把逐步形成、被修正和仍待验证的观点整理成可实现的工程文档。

## 项目一句话定义

这不是一个替代学校安排复习进度的 AI 班主任，而是一套：

> **由学校提供外部进度约束、由学习者完全控制模块内部学习方式、由 Agent 持续维护个人学习世界模型的监督式学习操作系统。**

学校决定“现在复习到哪里”；系统解决：

- 当前模块具体应该怎样学；
- 学习者已经理解什么、只是会做什么、真正不会什么；
- 什么解释最符合学习者的思考方式；
- 如何按真实考点和问题结构，而非教材目录组织知识；
- 如何从真实题库选出能检验迁移能力的题；
- 如何把随记变成经验证的长期知识；
- 如何使长期知识、方法论和个性化模型保持自洽，而不逐渐形成 stale docs；
- 如何通过隔离评测与 trial-and-error，演化一个压缩的行为世界模型。

## 最重要的设计结论

1. **LLM 不是长期状态本身。** 模型可替换，但证据、客观世界、学习状态、方法论版本和任务状态必须持久化。
2. **证据不可变，状态可重算，文档可重建。** 原始作答和反馈是事实源，掌握度是投影，专题 Markdown 是派生视图。
3. **客观世界与程序性方法论分离。** “现在是什么”与“面对它怎样行动”不是同一种记忆。
4. **意图分析、意图决议和意图实现分离。** 分析阶段允许多个假设；执行阶段只接收明确 contract。
5. **新证据首先是反例，不是 override。** 新旧冲突必须区分全局纠错、时间变化、作用域细化、例外、状态缺失和噪声。
6. **不要求模型输出伪精确 confidence。** 支持强度不能由篇幅、论据数量或自报数字决定，而应由解释覆盖、鉴别性预测、反例鲁棒性和真实结果确定。
7. **自主演化不是无限 Agent Loop。** 它应由持久目标、standing order、定时任务、事件触发、预算和 proposal/commit 治理组成。
8. **模型路由单位是 trail，不是单次调用。** 同一长对话中的模型、system prompt、方法论和评测保证具有路径依赖，不能随意逐轮替换。
9. **成本核心是 context-flow。** 多步对话反复回灌历史会产生关于步数的二次 token 项；评测候选 × fixture × 重复采样则产生扇出成本。
10. **即使所有后台演化暂停，前台学习系统仍必须完整可用。** 后台只负责改善系统，不能成为每次回答的必经路径。

## 文档目录

- [01-product-definition.md](01-product-definition.md)：需求边界、产品定位与核心原则
- [02-world-model-and-learning-state.md](02-world-model-and-learning-state.md)：考点图谱、证据、学习者状态、随记与迁移练习
- [03-components-and-dataflow.md](03-components-and-dataflow.md)：17 个逻辑组件与完整数据流
- [04-intent-conflict-and-evolution.md](04-intent-conflict-and-evolution.md)：意图分层、冲突治理、压缩世界模型与 Dream
- [05-conflict-resolver-system-prompt.md](05-conflict-resolver-system-prompt.md)：Conflict Resolver 初始系统提示词
- [06-context-economics-and-cost.md](06-context-economics-and-cost.md)：Token、缓存、评测扇出、延迟与年度成本模型
- [07-trail-model-affinity.md](07-trail-model-affinity.md)：为什么 trail 不能随意换模型，以及正确的路由与交接方式
- [08-implementation-roadmap.md](08-implementation-roadmap.md)：技术落地、MVP、演进阶段、评测与观测
- [09-open-questions.md](09-open-questions.md)：尚未解决的关键问题和建议实验

## 建议阅读顺序

第一次阅读：

```text
01 → 02 → 03 → 04 → 08
```

准备实现评测与自演化时：

```text
04 → 05 → 06 → 07 → 09
```

## 外部参考

- [OpenClaw](https://github.com/openclaw/openclaw)：Gateway、session、tool、event、automation 等 harness primitive
- [OpenClaw Memory](https://docs.openclaw.ai/concepts/memory)：分层记忆、混合检索、结构化 claim 与 dreaming
- [Claude Dreams](https://platform.claude.com/docs/en/managed-agents/dreams)：从旧 store 和 session 生成独立新 store，而非原地覆盖
- [FrugalGPT](https://arxiv.org/abs/2305.05176)：模型级联的成本—质量权衡
- [RouteLLM](https://proceedings.iclr.cc/paper_files/paper/2025/hash/5503a7c69d48a2f86fc00b3dc09de686-Abstract-Conference.html)：学习式强弱模型路由
- [LLMLingua](https://aclanthology.org/2023.emnlp-main.825/)：Prompt 压缩与预算控制

