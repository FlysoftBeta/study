# StudyHub

基于 Tauri v2、React 19 和 TypeScript 的本地学习工作台，统一接入仓库
`lib/` 下三套客户端：

- 畅言：学科、班级资料分页、详情/预览信息、MD5 与校验下载；
- 智学：作业列表、题目详情、提交状态、报告、H5 入口与附件下载；
- 新教育：学科、题型、教材、目录、规范化/原始题目分页与 JSON 导出。

## 架构

WebView 只负责 UI，通过单个 Tauri command 发送白名单动作。Rust 后端启动
`bridge/bridge.mjs`，由 Node.js 加载现有 `lib/*/dist` 客户端并处理 Session、签名、
限流和文件流。API token 不返回前端；Rust 后端会强制把 Session 写入当前用户的
应用数据目录，前端不能指定或导入 Session 文件。

当前构建要求本机安装 Node.js 20+。可用 `STUDYHUB_NODE` 指定 Node 可执行文件。

## 开发与验证

```bash
pnpm install
pnpm tauri dev

# 前端生产构建
pnpm build

# Rust/Tauri 检查
cargo check --manifest-path src-tauri/Cargo.toml
```

首次使用请打开“账号与设置”：输入畅言账号和密码后会同时建立畅言、智学会话；
再输入新教育账号和密码即可连接题库。账号密码不会持久化，登录成功后只保存会话。
畅言需要极验时会自动打开本机验证窗口，通过后继续登录。新教育所需的 Chrome
runtime 与两个登录流程使用的独立浏览器 Profile 均由应用自动管理。

进入班级资料时，StudyHub 会检查畅言 API token 的剩余有效期；已过期、没有过期
时间或剩余不足五分钟时，会使用 Session 中保存的 TGT 无验证码续期并原子保存新
Session。TGT 也失效时才需要重新登录。
