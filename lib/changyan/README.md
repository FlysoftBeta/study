# Changyan client

自用的畅言学生 TypeScript API client。结构参考相邻的 `xinjiaoyu` 客户端，
把认证状态、网关协议和班级资料业务分开：

- `AuthClient`：SSO 验证码策略、账号登录、共享 TGT/AT 与 API token；
- `SsoSession` / `AccountSession`：只保存一份 SSO TGT/AT，供畅言和智学共用；
- `Session`：畅言短期 token 领域对象，也可从私有 HAR 恢复；
- `APIClient`：统一生成 nonce、timestamp、Shield HMAC 和网关请求头；
- `StudyClient`：只读的学科、资料 metadata、预览与校验下载；
- `ZhixueAuthClient` / `ZhixueSession`：智学 AT、CAS JWT 与续期；
- `ZhixueClient`：只读的作业、题目、报告、附件预览和下载。

请求中的固定应用与设备身份集中在 [`src/auth-config.ts`](./src/auth-config.ts)。服务
URL 由各客户端自己持有，不属于认证配置。账号、密码、学校、班级等登录输入或
响应数据，以及旧 HAR 的 TGT、AT、token 和验证码也没有写死。

## 班级资料下载

```ts
import { AccountSession } from "@learn/changyan";

const session = (await AccountSession.load(".changyan/account-session.json")).changyan;
const study = session.api().study;

const chinese = await study.subjects.byName("语文");
if (!chinese) throw new Error("未找到语文学科");

const page = await chinese.materials.page({
  state: "pending",
  type: "document",
});

const material = page.items[0]!;
console.log(await material.metadata);

const result = await material.downloadTo("downloads/classstudy");
console.log(result.path, result.verified);
```

已有 ID 时直接构造惰性对象：

```ts
const subject = study.subject("01");       // 不发请求
const material = study.material("res-id"); // 不发请求

const subjectInfo = await subject.metadata;
const materialInfo = await material.metadata;
const downloadUrl = await material.downloadUrl;
```

`metadata`、`downloadUrl`、`preview`、`remoteMd5` 都是按需请求的异步 getter。
同一对象的 metadata 会缓存；分页已经返回的 metadata 会直接复用，不再补发详情
请求。需要参数的分页与落盘分别使用 `.materials.page(options)` 和
`.downloadTo(directory)`。

从抓包恢复临时 Session 并跑完整示例：

```bash
npm run build
npm run example:study
```

默认读取 `discoveries/classstudy/classstudy.har`，选择语文第一页中最小的待学习
资料，写入 `downloads/classstudy-ts/` 并校验服务端长度和 MD5。可用
`CHANGYAN_SESSION` 指向已保存 Session，或用 `CHANGYAN_HAR`、
`CHANGYAN_SUBJECT` 和 `CHANGYAN_OUTPUT_DIR` 覆盖默认值。

## 正常登录

`AuthClient` 不绑定某个极验实现。调用方把极验 SDK 包装成 `CaptchaSolver`，
返回 `captcha_output/gen_time/lot_number/pass_token` 即可：

```ts
import { AccountSession, AuthClient, ZhixueAuthClient } from "@learn/changyan";

const changyanAuth = new AuthClient();
const result = await changyanAuth.login({
  username: process.env.CHANGYAN_USERNAME!,
  password: process.env.CHANGYAN_PASSWORD!,
  captchaSolver: async ({ captchaId, challenge, loadUrl, verifyUrl }) => {
    return solveWithGeetestSdk({ captchaId, challenge, loadUrl, verifyUrl });
  },
});
const sso = await changyanAuth.extendForZhixue(result.sso);
const zhixue = await new ZhixueAuthClient().login(sso);
await AccountSession.create(sso, result.changyan, zhixue)
  .save(".changyan/account-session.json");
```

组合会话只保存一份顶层 TGT/AT。两个下游 token 可以分别无验证码续期，并通过
`AccountSession.update()` 串行、原子地更新同一文件：

```ts
const account = await AccountSession.update(".changyan/account-session.json", async (saved) => {
  const result = await new AuthClient().ensureFresh(saved.sso, saved.changyan);
  return result.changyan === saved.changyan
    ? saved
    : saved.withSso(result.sso).withChangyan(result.changyan);
});
```

`ensureFresh()` 默认在 token 剩余不足五分钟、已经过期或没有过期时间时调用
`sso.create.token`。需要忽略本地过期时间强制换取新 token 时，使用
`new AuthClient().renew(saved.sso)`。

也可以启动内置的本机桥接页，在浏览器里手动完成官方极验：

```bash
npm run auth:browser
# 打开 http://127.0.0.1:17873/
```

成功后默认同时建立畅言与智学会话并保存到 `.changyan/account-session.json`，
浏览器页面不会接触明文密码。

可传入明文 `password` 让客户端执行反转密码和 RSA/PKCS#1 v1.5，也可由调用方
传入已经生成的 `encryptedPassword`。配置中不保存账号或密码。

## 范围与字段设计

客户端只处理纯数据、metadata、预览和课件下载，不实现收藏、点赞、反馈、
学习完成写入或目录管理。资料 metadata 使用整理后的 `StudyMaterialInfo`，保留
`id/name/extension/sizeBytes/md5`、学科、分享来源、学习阶段、任务来源与截止时间
等对筛选、命名、分类和校验确有用途的字段；UI/互动字段不进入公开模型。

特别注意，服务端存在一个真实但反直觉的映射：列表返回 `resourceId`，下载、
预览与 MD5 接口却要求 Query 参数 `resId`。公共客户端始终叫 `id`，只在网关
边界转换成 `resId`。

API 逆向资料、HAR、DEX 和 Python 参数 demo 全部集中在 `discoveries/`：

- [班级资料 API 研究](./discoveries/classstudy/api.md)
- [登录 API 研究](./discoveries/stulogin/api.md)
- [Python 登录流参数 demo](./discoveries/stulogin/login_flow_demo.py)
- [智学作业 API 研究](./discoveries/zhixue/api.md)

## 智学作业与附件

智学使用独立于畅言学生网关的 CAS JWT，但直接消费组合账户中与畅言共享的 SSO
AT。刷新共享授权时由 `AuthClient.extendForZhixue()` 更新同一份 TGT/AT，智学不再维护
第二条 SSO 分支：

```ts
import { AccountSession, ZhixueAuthClient } from "@learn/changyan";

const account = await AccountSession.update(".changyan/account-session.json", async (saved) => {
  if (Date.parse(saved.zhixue.expiresAt) - Date.now() > 5 * 60_000) return saved;
  const sso = await new AuthClient().extendForZhixue(saved.sso);
  const session = await new ZhixueAuthClient().renew(sso, saved.zhixue);
  return saved.withSso(sso).withZhixue(session);
});
const session = account.zhixue;

const zhixue = session.api();
const page = await zhixue.homeworks.page({ bucket: "active" });
const homework = page.items[0]!;              // 列表 metadata 已注入

console.log(await homework.metadata);         // 零额外请求
console.log(await homework.details);          // 完整题组
console.log(await homework.submission);       // 学生作答状态
console.log(await homework.report);           // 自动区分普通/口语报告

const h5 = await homework.h5Page;              // 自动选作答/报告/习惯练习
if (h5) {
  console.log(h5.kind, h5.urlWithoutToken);    // 无 token；仍含作业/学生标识
  console.log(h5.url);                         // 可直接交给 WebView/iframe
}

for (const file of await homework.attachments) {
  console.log(await file.previewImageUrls);
  await file.downloadTo("downloads/zhixue");
}

const report = await homework.report;
if (report.attachments[0]) {
  await zhixue.attachment(report.attachments[0]).downloadTo("downloads/zhixue-report");
}
```

`h5Page` 是异步 getter：从分页得到的 homework 已有足够 metadata，生成页面不补
请求；只用 ID 构造的 homework 会在读取 getter 时查询详情。active 未提交自由出题
进入原版练习说明/作答页，completed 或已提交作业进入报告，习惯练习进入打卡页。
口语作业的 H5 入口不在现有 HAR 中，因此返回 `undefined`。完整 `.url` 在 fragment
中带 24 小时 CAS JWT，不要写日志；页面对象自身序列化时不会泄漏它。客户端只
负责生成入口，但官方 H5 内的提交按钮是真实有效的，嵌入时应由用户本人操作。

完整的只读附件下载示例：

```bash
npm run example:zhixue
```
