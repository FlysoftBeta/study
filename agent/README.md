# Context Engine

一个面向长期运行 LLM Agent 的第一版 Context Engine。它把用户可见的 Turn tree、实际计算的 Execution graph，以及模型真正消费的 Context revision graph 分开保存，并通过公开 TypeScript API 提供可嵌入的运行内核。

```bash
pnpm install
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

包入口导出 `ContextEngine`、领域类型、`InMemoryContextStore`、`JsonContextStore`、`ModelProvider`、`ScriptedModelProvider`，以及底层 revision/runtime 原语。最小用法见 [`docs/context-examples.md`](docs/context-examples.md)，语义设计和不变量分别见 [`docs/context-engine.md`](docs/context-engine.md) 与 [`docs/context-invariants.md`](docs/context-invariants.md)。

当前版本只提供 TypeScript API，不包含 HTTP、CLI、UI 或真实云模型 adapter。
