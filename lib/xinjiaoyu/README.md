# Xinjiaoyu client

自用的新教育题库 TypeScript 客户端。浏览器认证和 API 调用相互独立：

- `BrowserRuntime`：描述父项目准备好的 Chrome、profile 和启动参数。
- `BrowserAuthClient`：使用 runtime 登录，只返回 `Session`。
- `Session`：保存认证上下文，也可由抓包参数手工构造。
- `APIClient`：只负责签名、限流和业务资源。

## 构建时准备 Chrome

运行时不会下载浏览器。父项目在构建/部署阶段显式调用：

```bash
pnpm --dir lib/xinjiaoyu browser-runtime:install -- \
  --output .xinjiaoyu/browser-runtime
```

脚本从 Google 官方 stable `.deb` 解压 Chrome，并写出 `runtime.json`。可用
`XINJIAOYU_BROWSER_RUNTIME_DIR` 改变输出目录；重复调用会复用已安装 runtime。

## 浏览器认证

```ts
import { BrowserAuthClient, BrowserRuntime } from "@learn/xinjiaoyu";

const runtime = await BrowserRuntime.fromManifest(
  ".xinjiaoyu/browser-runtime/runtime.json",
  {
    userDataDir: ".xinjiaoyu/browser-profile",
    headless: true, // Puppeteer 24 => --headless=new
  },
);

const session = await new BrowserAuthClient(runtime).login({
  username: process.env.XINJIAOYU_USERNAME!,
  password: process.env.XINJIAOYU_PASSWORD!,
});
await session.save(".xinjiaoyu/session.json");
```

不使用 manifest 时，也可以显式初始化：

```ts
const runtime = await BrowserRuntime.initialize({
  executablePath: "/path/to/google-chrome",
  userDataDir: ".xinjiaoyu/browser-profile",
  headless: true,
  locale: "zh-CN",
  languages: ["zh-CN", "zh", "en-US", "en"],
  screen: {
    width: 1707,
    height: 1067,
    viewportHeight: 880,
    deviceScaleFactor: 1.5,
  },
});
```

CLI 使用同一套 API，默认读取 `.xinjiaoyu/browser-runtime/runtime.json` 并使用
`headless=new`；传 `--headed` 可打开窗口：

```bash
XINJIAOYU_USERNAME='账号' XINJIAOYU_PASSWORD='密码' pnpm auth
```

## Session 与 API

从文件加载并创建 API client：

```ts
import { Session } from "@learn/xinjiaoyu";

const session = await Session.load(".xinjiaoyu/session.json");
const api = session.api();
const subjects = await api.subjects.all;
```

也可以用抓包参数手工创建。`authorization`/`token` 与 `accessToken` 是必需项；
Cookie、签名会话和浏览器请求头按实际抓包填写：

```ts
const session = new Session({
  authorization: "JBY ...",
  accessToken: "...",
  cookie: "name=value; ...",
  clientSessionId: "...",
  safeCode: "...",
  userAgent: "...",
  acceptLanguage: "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7",
  secChUa: '"Google Chrome";v="151", "Chromium";v="151"',
  secChUaMobile: "?0",
  secChUaPlatform: '"Linux"',
});

const api = session.api({
  rateLimit: { concurrency: 1, minIntervalMs: 1500 },
});
```

`clientSessionId`/`safeCode` 可以省略，`APIClient` 会建立新的签名会话。
题库资源保持惰性：`api.subjects` 不发请求，等待 `all`、`byName()`、
`questions.page()` 或迭代 `questions.take()` 时才访问 API。

### 业务模型

默认 API 不直接暴露服务端的 `courseId/phaseId/key/value/logicTypeId` 等内部字段：

```ts
const chinese = await api.subjects.byName("语文");

chinese.info;
// { id: "10002", name: "语文", stage: "高中" }

(await chinese.books)[0];
// { id: "10", name: "必修上册", edition: "部编版", grade: "高一", semester: "上学期" }

const page = await chinese.questions.page({ pageSize: 20 });
page.items[0];
// {
//   id, questionType, difficulty, isSubjective,
//   stemHtml, optionsHtml, answerHtml, analysisHtml,
//   listeningTextHtml, translationHtml,
//   children, tags, sources, mediaUrls
// }
```

组合题的 `stemHtml` 是阅读材料，实际小题完整保存在递归的 `children` 中；每个子题都有自己的
题干、选项、答案和解析。古诗文接口返回的 `chineseText` 会规范化为 `translationHtml`。

分页使用 `items/pageCount/total`；`accessibleTotal` 表示服务端分页接口当前允许访问的数量上限。
需要服务端完整响应、内部 ID、时间戳或使用次数时，使用显式 raw 入口：

```ts
const rawPage = await chinese.questions.rawPage({ pageSize: 20 });
for await (const raw of chinese.questions.takeRaw(20)) {
  console.log(raw.logicTypeId, raw.createTime, raw.pickCount);
}
```

## CLI

```bash
# 使用保存的 Session 导出题目
pnpm fetch -- --subject 语文 --limit 200

# 构建与测试
pnpm build
pnpm test
```

## 完整示例

[examples/complete.ts](./examples/complete.ts) 演示浏览器认证、Session 重用和题目下载。
Session 与浏览器 profile 默认放在 `/tmp/xinjiaoyu-example/`；只要临时目录未被系统清理，后续运行不会再次登录。

```bash
# 第一次运行需要账号密码；默认下载 10 道语文题
XINJIAOYU_USERNAME='账号' XINJIAOYU_PASSWORD='密码' pnpm example

# 后续直接复用 /tmp 中的 Session，不需要账号密码
pnpm example

# 指定学科和数量
XINJIAOYU_SUBJECT='数学' XINJIAOYU_LIMIT=20 pnpm example
```

默认输出为 `/tmp/xinjiaoyu-example/<学科>-questions.json`。可通过
`XINJIAOYU_TEMP_DIR`、`XINJIAOYU_SESSION_PATH`、`XINJIAOYU_OUTPUT_PATH`、
`XINJIAOYU_BROWSER_RUNTIME` 覆盖相应路径。

这是对私有接口的自用封装，并非新教育官方 SDK。
