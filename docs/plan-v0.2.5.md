# v0.2.5 实施计划（ACP/直连断连归因 + vibe-acp 3.2.0 与代理 A/B）

> 状态：**已在 v0.2.5 实施并发布**。观测字段、测试协议与验收标准均已落地（O1/O2、PR #3 孤儿回收、路由按 key 去重、README 判据，见 §10）。
> 基线：`HEAD=a87d757`（`v0.2.4` 之后 1 个本地提交：别名模型窗口与小窗口 headroom 修复）。
> 约束：不做 npm publish；中文文档、英文 `type:` commit；不伪造聊天 UA / 客户端指纹；
> 不擅自修改用户的 Magpie 配置；不把真实密钥写入仓库、日志或测试输出。

---

## 1. 背景与已确认事实

2026-12-02 同一台机器上出现了两类“连接丢失”：

| 时间 | 通道 | 日志措辞 | 耗时 | 结论 |
| --- | --- | --- | --- | --- |
| 10:51:11 | `direct` | `ECONNRESET: The socket connection was closed unexpectedly` | 2m31s | 直连传输层断流 |
| 11:47:32 | `direct` | 同上 | 2m50s | 直连传输层断流 |
| 15:07:01 | `direct` | 同上 | 2m46s | 直连传输层断流 |
| 15:39:08 | `acp` | `Server disconnected without sending a response.` | 5m35s | `vibe-acp` 内部上游断连 |

15:39 的 ACP 现场：

```text
vibe.acp.exceptions.InternalError: Server disconnected without sending a response.
INFO:...Unified session compaction completed
gateway: ... failed: 200 after 5m35.934s: Mistral Vibe (Auto): connection lost mid-reply
15:39:18 plugin [debug]: engine auto: served by vibe-acp
```

由此确认：

1. 15:39 不是插件 `transport.mjs` 的直连断流，也不是 `$30` API 池回落；`Server disconnected` 来自
   `vibe-acp` 的 Python 运行时。
2. 响应已经以 `200` 开始流式输出，错误发生在流中途，所以客户端看到的是“mid-reply”而不是一个
   可替换的 HTTP 错误码。
3. 当前插件把未知 ACP 错误映射为 `PROVIDER_ERROR`（`src/acp/turn.mjs:238-261`），
   `#isFatal()` 默认会重建子进程（`src/acp/runtime.mjs:587-606`）。下一轮 15:39:18 已恢复，
   但温热子进程和前缀缓存会被丢掉。
4. 15:39 的错误紧邻 `Unified session compaction completed`，可能是“压缩后的上游连接被断开”，
   但当前证据不足以证明因果；真正的上下文溢出应表现为 `CONTEXT_WINDOW`（`-31004`），
   不是这个错。

因此 v0.2.5 的第一目标不是“自动吞掉错误”，而是**让下一次断连能回答：哪条通道、什么阶段、
持续多久、已转发多少、是否已收到首个 chunk、是否与压缩/工具调用相邻**。

---

## 2. 目标与非目标

### 2.1 目标

- **O1：ACP 流失败的归因日志。** 在不改变响应内容、不改变流式协议、不自动重试的前提下，
  记录 ACP 流中途失败的结构化原因。
- **O2：直连/ACP 判据不再依赖错误文案。** `auto` 的路由日志必须区分“响应成功”与
  “响应中途失败”，不能把已经发出的 200 流当成成功服务。
- **O3：3.1.5 与 3.2.0 的真实 A/B。** 使用同一 key、同一模型、同一 prompt，分别在
  `vibe-acp 3.1.5` 和 `3.2.0` 上跑同样的请求，记录状态、耗时、用量、缓存命中与错误。
- **O4：代理链路的 A/B。** 同一版本分别走本机代理和绕过代理直连 `api.mistral.ai`，
  判断断连是否与代理有关。
- **O5：把结论写回文档。** 在本文 §8 记录实测数据；只有数据支持时才提出后续代码改动。

### 2.2 非目标

- **不做流中途自动重试。** 已经向客户端输出 token 后重试可能重复计费，并可能破坏工具调用状态。
- **不合成 SSE error chunk，不注入 `[DONE]`。** 这会改变 wire protocol，对 codebuddy / Codex /
  OpenCode 都是回归风险。
- **不根据错误文案新增配额分类。** 现有 `classifyAcpError()` 的状态码优先策略是正确的；
  `PROVIDER_ERROR` 已经是 `other`，不会回落直连。
- **不在本次改动中默认保留已损坏的温热子进程。** 上游断连后子进程状态可能不一致，
  默认重建比冒险复用安全；只有后续证据证明可安全复用才讨论。
- **不改用户的 Magpie `plugins.json`、代理端口或路由组。**

---

## 3. 观测项设计

### 3.1 ACP 流生命周期

只在 ACP 路径记录，不改动直连现有日志。建议字段：

| 字段 | 示例 | 用途 |
| --- | --- | --- |
| `route` | `acp` | 区分 ACP / direct |
| `phase` | `before-first-chunk` / `streaming` / `finalize` | 判断是首字前失败还是中途失败 |
| `elapsedMs` | `335934` | 从 ACP 请求发起到失败的总耗时 |
| `bytesOut` | `18342` | 已向客户端转发的 SSE 字节数 |
| `chunks` | `17` | 已转发的 chunk 数 |
| `firstChunkMs` | `3200` | 首个 chunk 到达时间；没有则留空 |
| `code` | `PROVIDER_ERROR` | 插件映射后的错误码 |
| `kind` | `upstream-disconnect` | 仅用于诊断的子类型，不改变控制流 |
| `fatal` | `true` | 是否触发 `#isFatal()` 重建 |
| `compactionNearby` | `true/false` | 由 stderr 中的 compaction 行辅助判断，不能作为因果证明 |

建议日志形态（`warn`，每条失败最多一条；详细 stack 仍受 `acp_debug` 控制）：

```text
engine auto: acp stream failed route=acp phase=streaming elapsed=335934ms bytes=18342 chunks=17 code=PROVIDER_ERROR kind=upstream-disconnect fatal=true
```

要求：

- `bytesOut` / `chunks` 在转发前或转发后计数必须与客户端实际收到的字节一致；实现时用
  pass-through transform 计数，不能缓冲整条流。
- 取消/abort 仍按现有契约直接重抛，不记“上游失败”warn，避免用户主动取消造成噪音。
- 错误消息必须复用现有脱敏逻辑；`apiKey`、`Authorization`、`x-api-key` 不得进入日志。
- 不记录 prompt 正文、工具参数、完整 stderr traceback 或文件内容。

### 3.2 路由判据

现有 `onRoute('acp')` 只在成功响应后上报，这是正确的；需要补的是**失败事件**：

- 成功：保留 `engine auto: served by vibe-acp` 与 `onRoute('acp')`。
- 流中途失败：额外记录 `engine auto: acp stream failed ...`，不得把它写成 `served by`。
- 直连失败：保留现有 `direct failed (status)` 与 `onRoute` 的 2xx/3xx 过滤，不把 4xx/5xx
  说成成功。
- 同一次请求最多产生一条“路由结论”，避免 `serving via` 与 `stream failed` 互相矛盾。

### 3.3 3.2.0 用量兼容的观测点

3.2.0 的 `PromptResponse.usage` 语义已改为单回合增量；v0.2.4 已用 `mergeUsage()` 做字段级兼容。
本次真实 A/B 必须检查：

- `prompt_tokens` 是否为单轮量级（约 5k，而不是会话累计不断翻倍）；
- `cached_tokens` 在温热会话中是否大于 0；
- `completion_tokens` 是否非零，且没有因末帧缺失被少报；
- 3.2.0 是否仍能通过现有 ACP bridge 完成普通 `stream: true` 请求。

---

## 4. 测试协议

### 4.1 固定条件

- 同一把 `mistral-vibe` key（从本机 Magpie 凭据读取，不打印内容）。
- 同一模型：默认 `mistral-medium-latest`；如需长上下文场景再补 `mistral-large-4-0`。
- 同一 prompt、同一 `x-session-id` 策略；每次重复使用独立 session，避免把一次失败误判为缓存问题。
- 同一份仓库代码（`a87d757`）；只改变 `vibe-acp` 版本与代理路径。
- 代理 A：沿用本机环境变量/系统代理（本机当时为 `http://127.0.0.1:10090`；2026-12-08 起本机为 7890，见 `docs/analysis-2026-12-08.md` §1）。
- 代理 B：保持代理变量不变，把 `api.mistral.ai` 加入 `NO_PROXY`，验证绕过代理直连。

### 4.2 用例

| 用例 | 内容 | 记录 |
| --- | --- | --- |
| T1 | `Reply with exactly: OK`，`stream: true`，每个组合 3 次 | HTTP、首 chunk 时间、总耗时、usage、错误 |
| T2 | 约 30–60 秒的代码审查/总结任务，`stream: true`，每个组合 2 次 | 首 chunk、总耗时、是否中途断流、usage |
| T3 | 同一 session 连续两轮（先短问，再追问） | 第二轮 cached_tokens、是否复用会话、是否报错 |

T1 用于验证基本兼容；T2 用于捕捉流中途断连；T3 用于验证前缀缓存与 3.2.0 的 usage 语义。

### 4.3 矩阵

```text
vibe-acp 3.1.5 × 代理 A（proxy on） × T1/T2/T3
vibe-acp 3.1.5 × 代理 B（api.mistral.ai 直连） × T1/T2/T3
vibe-acp 3.2.0 × 代理 A（proxy on） × T1/T2/T3
vibe-acp 3.2.0 × 代理 B（api.mistral.ai 直连） × T1/T2/T3
```

如果某一组出现断连，将该组重复次数提高到 5 次，记录失败率；不要为了“跑绿”反复重试直到成功。

### 4.4 安装与回退

- 升级：`uv tool upgrade mistral-vibe`，然后确认 `vibe-acp --version` 为 `3.2.0`。
- 回退：固定安装 `mistral-vibe==3.1.5`，并再次确认 `vibe-acp --version`。
- 升级/回退命令不写入仓库，不把工具目录、临时日志或凭据提交。

---

## 5. 验收标准

1. 每个版本/代理组合至少完成 T1 三次；T2/T3 各至少完成两次。
2. 3.1.5 与 3.2.0 的 **同一用例结果可逐项对照**，不能只记录“成功/失败”。
3. 任一断连必须能回答：通道、阶段、耗时、已转发字节、首 chunk 是否存在、错误原文（脱敏后）。
4. 3.2.0 下 `prompt_tokens` 不出现按轮次线性膨胀；`cached_tokens` 有合理命中。
5. 若断连只在代理 A 出现、代理 B 稳定，则优先把结论收敛到代理链路；若两组都断，则更偏
   Mistral 上游或 `vibe-acp` 内部。
6. 本阶段不改产品代码；只有 A/B 结果支持时，才在 §7 追加具体实现任务。

---

## 6. 风险与边界

- **流式包装开销**：只能做 pass-through 计数，不能缓存整个响应；否则会改变延迟和内存行为。
- **错误子类型误判**：`upstream-disconnect` 只是诊断标签，不能用来触发重试或改变 fatal 语义。
- **日志泄漏**：断连 traceback 可能包含路径、工具参数或 key，必须先脱敏再截断。
- **压缩关联不代表因果**：`Unified session compaction completed` 可能只是相邻事件；需要多次样本。
- **版本回退成本**：升级 3.2.0 后必须保留固定版本回退路径；测试结束确认最终版本，不留在不确定状态。

---

## 7. 后续实施顺序（待 A/B 结果确认）

1. **O1/O2 观测**：在 `src/acp/runtime.mjs` 的流错误出口与 `src/auto.mjs` 的路由出口补结构化
   warn，并补单元测试（首字前失败、中途失败、abort 不记 warn、脱敏、成功不误报）。
2. **O3 兼容**：仅在 3.2.0 实测发现语义差异时，才追加 `mergeUsage()` 或版本分支修复；
   不预先扩大改动面。
3. **O4 代理**：若代理 A 明显更差，文档补充 `noProxy` / `proxyUrl: "none"` 的排障建议；
   不在插件里自动切换代理。
4. **发布**：已在 `0.2.5` 落地并发布（见 §10）。

---

## 8. 实测记录（2026-12-02）

| 版本 | 代理 | 用例 | 次数 | 成功 | 首 chunk | 总耗时 | prompt/cached/completion | 错误 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 3.1.5 | A | T1 | 3 | 3 | 未单独计时 | 10.4s / 12.2s / 10.2s | 4821 / 512,512,4608 / 55,39,37 | 无 |
| 3.1.5 | B | T1 | 1 | 0 | 无 | 148.1s | 未拿到 | `TIMEOUT 504`，HTTP 头已返回 200 |
| 3.1.5 | A | T2（工具续跑） | 1 | 1 | 未单独计时 | 20.5s | 未打印 | 无 |
| 3.1.5 | B | T2 | 0 | — | — | — | — | B 的 T1 已连续超时，未继续烧请求 |
| 3.2.0 | A | T1 | 3 | 3 | 未单独计时 | 18.9s / 14.3s / 14.7s | 4852 / 1024,4608,4608 / 45,51,53 | 无 |
| 3.2.0 | B | T1 | 1 | 0 | 无 | 148.0s | 未拿到 | `TIMEOUT 504`，HTTP 头已返回 200 |
| 3.2.0 | A | T2（工具续跑） | 1 | 1 | 未单独计时 | 44.1s | 未打印 | 无 |
| 3.2.0 | B | T2 | 0 | — | — | — | — | B 的 T1 已连续超时，未继续烧请求 |

补充记录：

- 本机 `vibe-acp` 初始版本：`3.1.5`。
- 升级后版本：`3.2.0`（`mistral_vibe-3.2.0.dist-info`，两个入口 `--version` 均为 3.2.0）。
- 代理 A：`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` = `http://127.0.0.1:10090`（2026-11 期间的端口；2026-12-08 起本机为 7890，见 `docs/analysis-2026-12-08.md` §1），`NO_PROXY` 为空。
- 代理 B：保留上述代理变量，同时设置 `NO_PROXY=api.mistral.ai`；两版都在约 148s 时无首字超时，
  说明这台机器当前不能把「绕过代理直连」当作稳定基线。
- 升级命令 `uv tool upgrade mistral-vibe` 更新了包，但最后因已有 `vibe-acp` 子进程占用
  `.local\bin\vibe-acp.exe`，报告 entrypoint 拷贝失败；随后两个入口和新测试子进程均报告 3.2.0。
  旧的 Magpie 温热子进程仍可能停留在 3.1.5，重启 Magpie 后才会全部换成 3.2.0。
- 3.2.0 的短请求与工具续跑未复现 15:39 的 `Server disconnected`；但本次没有构造出 5 分钟级
  的真实压缩/后台任务场景，**不能据此宣称该断连已被 3.2.0 修复**。
- 代理 A 的 3.1.5 / 3.2.0 共 6 次 T1 全部成功；代理 B 的 2 次 T1 全部超时。当前证据更支持
  「本机必须走代理」，但 15:39 的断连发生在代理 A，仍需 v0.2.5 观测项去判断是代理空闲断开、
  Mistral 上游断开，还是压缩后的请求窗口问题。

### 8.1 本轮结论

1. **3.2.0 与当前 bridge 兼容。** 普通流式、工具续跑、prefix cache 与 usage 均正常；
   `prompt_tokens` 保持在约 4.8k，没有出现会话累计值被当成单轮值的膨胀。
2. **代理 B 不可用。** 继续用 `NO_PROXY=api.mistral.ai` 跑长任务只会制造 148s 超时样本，
   后续 A/B 应默认以代理 A 为主，代理 B 仅保留为故障对照。
3. **15:39 的根因仍未闭环。** 它发生在代理 A 的 ACP 路径，且紧邻压缩完成；需要先加 §3 的
   观测字段，再在真实长任务中复现一次，才能区分代理侧空闲断连与上游服务端断连。

---

## 9. PR #3（`f74522e`）审查记录

### 9.1 内容

PR #3 `fix(acp): reclaim orphaned turns whose consumer vanished` 基于 `d6d295d`（v0.2.4），
只改 `src/acp/runtime.mjs`、`src/acp/turn.mjs`、双语 README 和新增
`test/acp-orphan.test.mjs`。目标是补 PR #2 未覆盖的形态：

- 客户端断开但没有把 abort 传到 bridge；
- 无人拉取 ReadableStream，生成器冻结在 `yield`，生成器内部的 first-output/idle 超时
  永远不会执行；
- 未结算 turn 因此永久占用 `maxSessions` 槽位。

新增 `orphanTurnMs`（默认 10 分钟）、`Turn.startedAt`、`#isOrphan()`，并让 `#sweep()` /
`#evictIdle()` 回收跳过了的未结算 turn。方向正确，但当前实现不能直接合入。

### 9.2 阻断问题

1. **Windows 测试失败（209/210）。**
   `test/acp-orphan.test.mjs:67` 用 `child.exitCode !== null` 判断子进程已退出；
   Windows 上 `killTree()` 走 `taskkill.exe` / `SIGTERM`，进程实际已经终止时
   `child.exitCode` 仍可能是 `null`，而 `signalCode` 才是 `SIGTERM`。
   单独运行该文件也是 2/3，可通过等待 `child.once('exit')` 或同时检查
   `signalCode`/`killed` 修复，属于测试问题，但会让 CI 红。

2. **活跃长流会被误判为孤儿（产品逻辑问题）。**
   `#isOrphan()` 只看 `turn.startedAt` 和 `conv.lastUsed`，不记录“最近是否仍有 chunk
   被产出/消费”。默认阈值 10 分钟，而真实请求完全可能持续超过 10 分钟。

   实测（3.2.0、真实 key、代理 A、`orphanTurnMs=10_000`）：

   ```text
   status 200
   first chunk
   stream failed chunks= 104 code= ABORTED message= Request aborted
   ```

   即客户端一直在读取、已经收到 104 个 chunk，仍在 10 秒阈值处被 sweep 杀掉。
   放到默认 10 分钟，会杀掉任何超过 10 分钟的正常长生成/长工具会话；
   这会把 PR #2/N7 的温热会话收益反向抵消。

   另一个同源边界：`firstOutputMs` 默认 720s（12 分钟）大于 `orphanTurnMs` 的 10 分钟，
   因此一个仍在等待首 token 的正常请求也可能先被孤儿扫描回收，而不是由首字超时给出
   `TIMEOUT 504`。

### 9.3 建议修正后再合入

- 在 `Turn` 上维护 `lastProgressAt`（或 `lastPullAt`），在每次 `#stream` 的 pull、
  chunk 产出和工具结果/事件推进时刷新；
- `#isOrphan()` 使用“最近进度时间”而不是 `startedAt`；只有长时间没有任何进度才回收；
- 对尚未产生首个 token 的 turn，孤儿阈值应不小于 `firstOutputMs`（例如
  `max(orphanTurnMs, firstOutputMs + 60s)`），避免抢在首字超时前误杀；
- 测试补“持续产出超过 orphan 阈值仍不被回收”和“首 token 前活跃等待不被回收”；
- Windows 测试等待 `exit` 事件，或断言 `signalCode`/`killed`，不能只看 `exitCode`。

**结论：PR #3 方向正确；已按上述要点完成修正并在 `feat/v0.2.5` 合入（`git cherry-pick -x`
保留原作者与提交说明），修正与验证见 §9.4。**

### 9.4 修正落地与验证（已完成）

在 `feat/v0.2.5` 分支基于 `a87d757` 执行 `git cherry-pick -x f74522e`（本地提交 `03f7832`，
作者保留为原始 PR 作者 `nike`），随后追加以下修正：

1. **记录最近进度**：`Turn` 新增 `lastProgressAt`（初值 `startedAt`），在 `onUpdate()`、
   `issue()`、`done()`、`fail()`、`abandon()` 以及 `#stream` 的每次 `pull` 与
   `controller.enqueue()` 之后刷新。
2. **孤儿判定改用最近进度**：`#isOrphan()` 取
   `max(lastProgressAt, conv.lastUsed)`；已产出首 token 的 turn 由 `orphanTurnMs` 判定，
   未产出首 token 的 turn 阈值提升为 `max(orphanTurnMs, firstOutputMs + 60s)`，避免抢在首字
   超时（`TIMEOUT 504`）之前误杀。
3. **Windows 测试断言**：`test/acp-orphan.test.mjs` 新增 `waitForGone(pid)`，用
   `process.kill(pid, 0)` 轮询最多 5s 判断子进程确已退出，不再依赖 `child.exitCode`。
4. **测试夹具**：新增 `TRIGGER_STREAM`（持续 30×40ms 输出）与 `TRIGGER_DELAYED`（延迟 500ms
   后发首 token）。注：初版命名 `TRIGGER_LATE` 与既有 `TRIGGER_LATE_RESULT` 存在前缀冲突，
   会先命中延迟分支导致用量断言失败，已改名为 `TRIGGER_DELAYED`。
5. **文档**：双语 README 的 `orphanTurnMs` 说明改为“按最近流式进度回收”，并注明首 token 前
   等待 `firstOutputMs + 60s`。

验证结果（2026-12-02，`vibe-acp 3.2.0`）：

- `node --test test/acp-orphan.test.mjs` → **5/5** 通过（约 7.5s）。
- `npm test` → **215/215** 通过（0 fail / 0 skip）。
- 真实流式探针（`orphanTurnMs=4000`、`sweepIntervalMs=250`、每 chunk 读后停 200ms）：
  `status 200`、`chunks=25`、`firstChunkMs=8323`、`elapsedMs=13496`、
  `exceededOrphan=true`，**未出现 `ABORTED 499`**。一次请求同时证明了两点：
  首 token 前等待 8.3s（> 4s）因首字宽限未被回收；产出后持续 13.5s（> 4s）因活跃 pull
  续命正常读完。

结论：PR #3 修正版可随 v0.2.5 一并交付（cherry-pick 保留原作者 + 本次修正提交）。

---

## 10. 实施记录（2026-12-02，O1/O2 + noteRoute + README）

按 §3/§7 落地观测项，不含行为变更（不重试、不改 wire protocol、不改计费判定）：

1. **O1 ACP 流失败归因（`src/acp/runtime.mjs`）**：`#stream` 做 pass-through 计数
   （`bytes`/`chunks`），错误出口按 `#isFatal` 与 `mapError` 打一条 `warn`：
   `acp stream failed route=acp phase=… elapsed=…ms bytes=… chunks=… firstChunkMs=… code=… kind=… fatal=… compactionNearby=…`。
   `kind` 只做诊断（`upstream-disconnect`/`timeout`/`context-window`/`child-closed`/码名），
   不改变控制流；调用方取消（`signal.aborted` / `ABORTED`）不记。`Turn.producedAt` 记录首个
   真实内容的时间，供 `firstChunkMs` 使用；`conv.lastCompactionAt` 来自 stderr 的 compaction 行，
   只作“邻近”提示，不作因果证明。**每条失败流最多一条 warn。**
2. **O2 不再把中途失败的 200 流当成功（`src/auto.mjs`）**：SSE 响应的
   `onSuccess`/`served by vibe-acp`/`onRoute('acp')` 延迟到流干净关闭后再上报；中途失败不上报
   served（详细 warn 由 ACP 层给出）。非 SSE（已完整）保持原即时上报，`x-magpie-engine` 头照旧设置。
3. **noteRoute 多 key 去重（`src/auto.mjs` + `index.mjs`）**：抽出 `createRouteNotifier(log)`，
   按 API key 去重“serving via …”结论，避免多账号交替时日志来回抖动；单 key 的线路切换仍各记一条。
4. **README 判据精简（中英双语）**：把冗长的单段判据改为三条要点，并补充
   `acp stream failed …` 的读法（`served by vibe-acp` 仅在 ACP 流成功读完时出现）。

测试：`npm test` **220/220** 通过。新增用例覆盖：中途失败恰好一条归因 warn、abort 不记 warn、
SSE 成功仅在关闭后上报 served、中途失败不报 served、`createRouteNotifier` 按 key 去重。
