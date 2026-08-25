# Context Engine

一个面向长期运行 LLM Agent 的第一版 Context Engine。它把用户可见的 Turn tree、实际计算的 Execution graph，以及模型真正消费的 Context revision graph 分开保存，并通过公开 TypeScript API 提供可嵌入的运行内核。

```bash
pnpm install
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

包入口导出 `ContextEngine`、领域类型、`InMemoryContextStore`、`JsonContextStore`、Provider port，以及薄层 `AgentRuntime`、`ToolRegistry` 和 Tool port。Context Engine 用法见 [`docs/context-examples.md`](docs/context-examples.md)；Runtime 循环与恢复边界见 [`docs/agent-runtime.md`](docs/agent-runtime.md)；语义设计和不变量分别见 [`docs/context-engine.md`](docs/context-engine.md) 与 [`docs/context-invariants.md`](docs/context-invariants.md)。

当前版本只提供 TypeScript API，不包含 HTTP、CLI、UI 或真实云模型 adapter。

## 最小 Agent Runtime 示例

```ts
import {
  AgentRuntime,
  ContextEngine,
  ScriptedModelProvider,
  ToolRegistry,
} from "context-engine";

const provider = new ScriptedModelProvider([
  {
    toolCalls: [
      {
        id: "lookup-1",
        name: "lookup",
        arguments: { key: "language" },
        toolRevision: "1",
      },
    ],
  },
  { content: "The project is written in TypeScript." },
]);
const engine = new ContextEngine({ provider });
const conversation = await engine.createConversation({
  mode: "interactive",
  systemInstructions: ["Answer from Tool evidence."],
});
const turn = await engine.createTurn({
  conversationId: conversation.id,
  parentTurnId: null,
  userContent: "Which language is this project using?",
});
const { rootBranch } = await engine.startRun({ turnId: turn.id });

const tools = new ToolRegistry();
tools.register({
  name: "lookup",
  revision: "1",
  retryMode: "read-only",
  async execute({ arguments: args }) {
    return { kind: "success", content: { request: args, value: "TypeScript" } };
  },
});

const result = await new AgentRuntime({
  contextEngine: engine,
  tools,
}).runBranch({ branchId: rootBranch.id });
const finalBranch = await engine.getBranch(rootBranch.id);
const messages = await engine.getMaterializedContext(
  finalBranch.contextRevisionId,
);
console.log(result, messages);
```
