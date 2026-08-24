# 06. Context Economics、延迟与年度成本

## 6.1 为什么不能凭“每天聊几次”估算

科学估算必须把以下因素分别建模：

- 稳定前缀与动态上下文；
- Prompt cache 命中；
- 多步 trail 的历史回灌；
- 输出与隐藏/计费推理 token；
- 评测候选 × fixture × 重复采样；
- 模型路由；
- 工具、搜索、缓存存储；
- 串行/并行延迟；
- 模型切换的交接与质量损失。

## 6.2 单次调用成本方程

对工作流 \(w\) 的第 \(s\) 次调用，定义：

- \(F_{w,s}\)：可缓存稳定前缀；
- \(D_{w,s}\)：动态上下文；
- \(Y_{w,s}\)：输出及计费推理 tokens；
- \(h_{w,s}\)：缓存命中率；
- \(q_{w,s,m}\)：路由到模型 \(m\) 的概率；
- \(p_m^{in},p_m^{cache},p_m^{out}\)：单价。

年度成本：

\[
C_{year}=\sum_wN_w\sum_s\sum_mq_{w,s,m}
\left[
p_m^{in}(D_{w,s}+(1-h_{w,s})F_{w,s})
+p_m^{cache}h_{w,s}F_{w,s}
+p_m^{out}Y_{w,s}
\right]
+C_{tools}+C_{storage}
\]

Token 价格按百万计时，括号内 token 数除以 \(10^6\)。

## 6.3 多步上下文的二次项

若初始动态上下文为 \(D_0\)，每步追加 \(\Delta\)，一项任务运行 \(K\) 步：

\[
D_s=D_0+(s-1)\Delta
\]

总输入：

\[
\sum_{s=1}^{K}D_s=KD_0+\frac{K(K-1)}2\Delta
\]

例：初始 4k、每步新增 1k、五步：

```text
4k + 5k + 6k + 7k + 8k = 30k input
```

因此 Agent 步数不仅线性增加调用次数，还通过历史增长产生二次项。语义 checkpoint、隔离子任务和有界 context compiler 的经济意义由此产生。

## 6.4 Evaluation Harness 扇出

一次 prompt 优化：

\[
C_{opt}=G\times E\times R\times C_{trial}+C_{candidate}+C_{final}
\]

- \(G\)：候选数；
- \(E\)：每个候选的 eval 数；
- \(R\)：重复种子数。

```text
8 candidates × 50 evals × 3 repeats = 1200 trials
```

应采用 successive halving：

```text
8 candidates × 8 cheap evals
→ Top 2 × 30 relevant evals
→ Winner × full holdout
```

并建立 eval dependency，只重跑受影响 scope。

## 6.5 路由优化

理论目标：

\[
\min_\pi\mathbb{E}[C_\pi]
\]

满足：

\[
\mathbb{E}[L_\pi]\le\epsilon,
\quad P(critical\ regression)\le\delta
\]

但本项目不是独立 query，因此路由粒度必须修正为 trail-level。详见 [07-trail-model-affinity.md](07-trail-model-affinity.md)。

## 6.6 简化表达的净价值

若某段方法论缩短 \(\Delta T\) tokens，未来预计调用 \(N\) 次：

\[
V_{simplify}=\Delta T\times N\times p_{input}
-C_{optimization}
-\mathbb{E}[C_{regression}]
\]

只有 \(V_{simplify}>0\) 才值得自动运行简化。否则可能为了节省少量长期 token，先用评测烧掉更多成本。

## 6.7 延迟模型

单次调用：

\[
T_{call}=T_{queue}+T_{prefill}(I,h)+\frac{Y}{v_{decode}(I)}
\]

完整工作流：

\[
T_{workflow}=\sum_{serial}T_i+\max_{parallel}T_j
\]

必须实测：

- TTFT；
- output tokens/s；
- p50/p90/p99；
- 不同 input length；
- cache hit/miss；
- 不同时间段和服务档位。

## 6.8 使用强度修正

学习者明确指出：

```text
6 科 × 每科每天至少 5 个大型探讨
= 30 个大型探讨/天
```

按 300 个学习日：

\[
N=9000\ trails/year
\]

若年度总预算 ¥10,000：

\[
10000/9000\approx¥1.11/trail
\]

若预留 30% 给后台：

\[
10000\times70\%/9000\approx¥0.78/trail
\]

所以要守住一万元，每个大型探讨的前台平均成本不得超过约 ¥0.78。

## 6.9 三种大型探讨形态

### A. 有界上下文

```text
4轮 × 平均6k input = 24k input
4轮 × 平均1.5k output = 6k output
```

### B. 普通滚动

```text
6k+8k+10k+12k+14k+16k = 66k input
总 output/reasoning = 12k
```

### C. 深度 Agent

```text
8k+11k+14k+17k+20k+23k+26k+29k = 148k input
总 output/reasoning = 24k
```

## 6.10 当前价格下的情景计算

代表价格：

- Claude Sonnet 5：$2/M input，$10/M output；
- Claude Opus 5：$5/M input，$25/M output；
- Gemini 3.6 Flash：约 $0.75/M input，$3.75/M output；
- DeepSeek V4 系列依模型和时段不同，官方列出明显更低的输入/输出档位。

参考：[Claude](https://platform.claude.com/docs/en/about-claude/pricing)、[Gemini](https://ai.google.dev/gemini-api/docs/pricing)、[DeepSeek](https://api-docs.deepseek.com/quick_start/pricing/)、[OpenAI](https://developers.openai.com/api/docs/pricing)。

在不计缓存、按约 $1≈¥7.2 的情景下：

| Trail 类型 | Gemini Flash | DeepSeek 较高价档 | Sonnet 5 | Opus 5 |
|---|---:|---:|---:|---:|
| A：24k/6k | 约 ¥2,600/年 | 约 ¥3,600/年 | 约 ¥7,000/年 | 约 ¥17,500/年 |
| B：66k/12k | 约 ¥6,100/年 | 约 ¥8,700/年 | 约 ¥16,300/年 | 约 ¥40,800/年 |
| C：148k/24k | 约 ¥13,000/年 | 约 ¥18,800/年 | 约 ¥34,700/年 | 约 ¥86,800/年 |

这些是情景，不是预测。真实值取决于 provider tokenization、推理 tokens、缓存命中和实际 trail 分布。

## 6.11 修正后的预算结论

- 低价模型主导且 context 有界：约 ¥5,000～10,000；
- 中档模型主导或普通滚动：约 ¥10,000～25,000；
- 旗舰主导或大量完整回放：可能 ¥20,000～80,000；
- 一万元更适合作为优化良好后的目标，不是自然成本；
- 在 trail 不能随意换模型的条件下，两万元可能更接近普通滚动场景的中位量级。

## 6.12 科学估算需要的遥测

```ts
interface ModelUsageTrace {
  workflowType: string
  jobId: string
  parentJobId?: string
  trailId?: string
  provider: string
  model: string
  agentRevision: string
  promptRevision: string
  worldGeneration: number
  prefixHash?: string
  cachedInputTokens: number
  uncachedInputTokens: number
  outputTokens: number
  reasoningTokens?: number
  stepIndex: number
  totalSteps: number
  startedAt: string
  firstTokenAt?: string
  finishedAt: string
  evalCandidateId?: string
  evalFixtureId?: string
  outcomeAccepted?: boolean
}
```

上线后运行 7～14 天：

1. 按 workflow/trail 分类；
2. 得到 \(N,K,D,F,\Delta,Y,h,q\) 的经验分布；
3. 使用不同厂商价格向量重计价；
4. Bootstrap 或 Monte Carlo 模拟 300 个学习日；
5. 输出年度 p50/p90/p99；
6. 分解成本方差贡献；
7. 再确定后台预算、缓存、路由和 eval 频率。

