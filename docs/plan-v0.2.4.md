# v0.2.4 实施计划（可观测性 + 上下文窗口整形 + vibe-acp 3.2.0 计费兼容 + 参考项目取舍）

> 状态：**审查通过，待施工（两轮审查 + 修订已并入）。A 项代码已改但尚未提交，B/C/D/F 项未动源码**。
> 基线：`HEAD=66531a6`（`v0.2.3` 之后 2 个未推送提交：内部 abort → 500、Retry-After 下限与 `error_code` 归一）。
> 工作区现状：`index.mjs`、`src/transport.mjs` 为本计划 A 项的未提交改动；另有未跟踪的
> `docs/code-review-2026-12-01.md`、`docs/release-notes-v0.2.4.md`（后者需在发版时按实际内容重写）。
> 约束：不做 npm publish（GitHub 分发）；中文文档、英文 `type:` commit；不伪造聊天 UA / 客户端指纹；
> 不擅自改用户的 Magpie 配置。

---

## 1. 结论摘要

本版只做五件事（A–D + F），全部围绕「**让问题可归因**」「**让宿主与 `vibe-acp` 的上下文口径一致**」「**前向兼容 `vibe-acp` 3.2.0 的计费语义**」：

| 编号 | 优先级 | 内容 | 状态 |
| --- | --- | --- | --- |
| A | P0 | 传输层中途断流/空闲/首字节失败的可归因日志（`direct` / `control-plane` 标签、耗时、已转发字节、错误码） | 代码已改，待补测 |
| B | P0 | `auto` 路由原因日志：用 `onRoute(engine, reason)` 取代「读响应头猜测」，首次/切换时 `info`，`acp-unavailable` 一次性 `warn` | 待施工 |
| C | P1 | 向宿主公布 `vibe-acp` 真正会压缩的窗口（`min(max, autoCompact) - 16K`），消除「宿主以为 1M、子进程 90% 就静默压缩」的错位 | 待施工 |
| D | P2 | ACP 诊断日志与 `ACP_CLOSED` 尾部对账号 key 脱敏 | 待施工 |
| F | P0 | `done` 用量优先流式累计 `turn.usage`，前向兼容 `vibe-acp` 3.2.0 的 per-turn `PromptResponse.usage`（见 §2.4） | 待施工 |

延期一项（本版只留设计，不写代码）：**ACP `session/load` 恢复**（替代空闲淘汰后的全量重放）。

明确不采纳：按 RAM 自适应会话数、按「账号 × 模型」失败隔离、请求排队信号量、历史裁剪中间件。

另：`vibe-acp` 3.2.0 评估见 §2.4 —— 已隔离实测复现 3.2.0 的少报 Bug，**F 属必做**（3.2.0 已是默认最新版）；是否改 README 推荐版本表述待定。

---

## 2. 参考项目更新与分析

### 2.1 更新结果（2026-12-02）

| 仓库 | 最新提交 | 说明 |
| --- | --- | --- |
| `magpie-mistral-code` | `1836fbd` | 402 明细 + 自动同步工作流；402 明细本仓库已具备 |
| `MistralVibe2API` | `ea543e6` | 无相关新增 |
| `mistral-vibe` | `4f1f29be`（v3.2.0） | `/hooks`、`vibe --model`、键盘导航；配置键未破坏，但 **ACP 用量语义有变更，见 §2.4** |
| `dsh-plugin-bundle` | `e61a155` | 20 图预算 / `IMAGE_OFFLOAD_REQUIRED`（本仓库已有 413 图片预算） |
| `plugins` | `e6380653` | `history-trim`、`agy-cli`、`kiro` 等更新 |
| `pi-mistral-pool` | `cb01388` | 新参考项目，见 2.2 |

### 2.2 `pi-mistral-pool` 的可借鉴点

它基于 `dsh-mistral-pool 0.5.0` 移植到 Pi，多账号调度不是本仓库的目标，但有三处实现值得吸收：

1. **上下文窗口整形（最高价值，本版采纳）**
   - `lib/acp-runtime.js:552-562`：`piContextWindow(spec) = min(maxContextLength, autoCompactThreshold) - 16_000`。
   - 注释写明原因：**必须让宿主先于 Vibe 压缩**，否则 Vibe 自己压缩会丢掉宿主仍以为模型能看到的历史。
   - 本仓库现状：`src/core.mjs:309-337` 的 `toOpenCodeModel()` 把
     `limit.context` 报成完整 `max_context_length`；而 `src/acp/config.mjs:39-51` 给子进程写的
     `auto_compact_threshold` 是 `round(context * 0.9)`。于是宿主可能一直发到 ~97%×1M，
     子进程在 90% 就静默压缩——正是「context 到 90%+ 就中断/丢历史」的结构性来源之一。
2. **ACP `session/load` 恢复（本版只设计）**
   - `lib/acp-runtime.js:1946-1969`：仅当 `fingerprint` 相同、历史仍是已见历史的延续时，
     用 `#newInput` 只发新增内容；
   - `:2142-2168`：`session/load` 25s 超时，失败则丢弃记录并退回全量重放；
   - `:2465-2491`：空闲淘汰时保留会话存档，最多 64 个。
   - 本仓库已有稳定的 `sessionsDir`（v0.1.2 修复），具备实现基础，但需要跨 `#reset()` 保存
     `sessionId / fingerprint / knownDigests / prevDigests / reportedUsage`，风险中等，放入 0.2.5。
3. **密钥脱敏（本版采纳一部分）**
   - `lib/pool.js:103-109`：把池内所有 key 替换成 `[redacted]` 后再写 `lastError` / stderr。
   - 本仓库 `src/acp/runtime.mjs:462-464, 475` 直接把 `vibe-acp stderr` 与尾部拼进日志/错误，
     没有脱敏；本版补上（单账号，只需脱敏当前 key）。

其余两点评估：

- RAM 自适应容量（`lib/pool.js:13-20`）：本仓库是「一个 API key 一座桥」，`maxSessions` 默认已 8，
  且 N7 已修好被遗弃 park 占槽的问题；再引入内存公式收益有限，且会改变现有 503 契约，不做。
- 失败分类（`lib/pool.js:149-178`）：本仓库 `src/auto.mjs` 的分类更细（402/401/413 已分开），
  只有「账号 × 模型」隔离不适用（多账号在 Magpie 路由层）。

### 2.3 其他仓库的取舍

- `mistral-vibe 3.2.0`：`auto_compact_threshold` / `enabled_tools` / `bypass_tool_permissions` /
  `include_project_context` 仍存在；`vibe/acp/agent.py` 仍声明 `load_session=True`，
  `session/new` / `session/load` 语义未变。本机实测仍是 `vibe-acp 3.1.5`。**但 3.2.0 有一处直接
  影响本插件计费的语义变更（`PromptResponse.usage` 改为单回合增量），详见 §2.4，必须测并处理。**
- `plugins/history-trim`：它是 Magpie 网关中间件，删/折历史会改前缀、打掉 prompt cache；
  本插件不应内置同类裁剪，不采纳。
- `plugins/agy-cli` 的 `bridge-heal` / `park-reread`：解决的是 shim + 控制端口，不是 ACP 子进程，
  不适用。
- `magpie-mistral-code` 的 402 明细：本仓库 `src/billing.mjs:77-135, 184-216` 已具备，无需重复。

### 2.4 `vibe-acp` 3.1.5 → 3.2.0 兼容性评估（本轮新增，重要）

结论：**3.2.0 值得单独测一遍，但不要就地替换 3.1.5 基线；更关键的是 0.2.4 必须先修一处计费语义**。

已核对的差异（`D:\workspaceAI\mistral-vibe`，`git diff v3.1.5 v3.2.0`，本机安装版 3.1.5 也已比对）：

| 面 | 3.1.5 | 3.2.0 | 对本插件的影响 |
| --- | --- | --- | --- |
| `PromptResponse.usage`（`session/prompt` 结果） | `stats.token_usage` = **会话累计** | 减 `usage_at_start` = **单回合增量**（`agent.py:_usage`） | **高**：`#takeTurnUsage` 在 `runtime.mjs:875,922` 优先用 `event.result.usage`，会把「单回合增量」再减一次基线 → 跨轮严重少报/抖动 |
| 流式 `session/update` `_meta` | `promptTokens=session_prompt_tokens` 累计 | **仍是累计**（`agent.py:1933-1942`，未变，且新增 `lastTurnTotalTokens`） | 无：`turn.usage` 仍可作累计基线 |
| 配置键 `auto_compact_threshold`/`max_context_length`/`[session_logging] save_dir`/`enabled_tools`/`bypass_tool_permissions`/`include_project_context` | 有 | **全部仍在** | C 项不受阻，但需在 3.2.0 真机复验一次 |
| 错误映射 | 额度/上下文错误常变内部错误 | 额度→rate-limit（带重置日）、上下文→建议 `/compact`/新会话 | 好：与 `classifyAcpError` 的 RATE_LIMIT / CONTEXT_WINDOW 更契合 |
| 其它 | — | 「Vibe 启动更快」、`${PLUGIN_DATA}` 语义变化、ACP 广告 HTTP MCP、残留会话目录 1h 清理、`enable_builtin_models` 新键 | 与本插件基本无关；启动更快可能缓解 20s 加载超时 |

`#takeTurnUsage` 为什么会在 3.2.0 出错（精确推演）：基线 `reportedUsage` 记上一轮值。3.2.0 下
`norm` 是「本轮增量」（如 5000）却被当成累计：t1 基线 0 → 报 5000；t2 增量 5500 被减基线 5000
→ 报 500；t3 增量 5200 < 基线 5500 → 走非单调分支报 5200。结果是**忽高忽低、多数严重少报**，
宿主据此延迟压缩，最终仍由 Vibe 自身 90% 压缩（丢历史）——正是 v0.1.6 修掉的病根复发。

处理（并入 0.2.4 作为 §4 F 项）：`done` 路径改为优先用流式累计 `turn.usage`、仅缺省才回退
`event.result?.usage`（`turn.usage ?? event.result?.usage`）。这对 3.1.5（两者都累计）与
3.2.0（`turn.usage` 累计、`result` 增量）都正确。

隔离冒烟（真机，不替换 3.1.5）：`uv venv .tmp-vibe320 && uv pip install "mistral-vibe==3.2.0"`
（走本机 10090 代理；2026-11 期间的端口，2026-12-08 起本机为 7890，见 `docs/analysis-2026-12-08.md` §1）只为拿 3.2.0 的 `vibe-acp`；再用 `scripts/acp-smoke.mjs` 或最小
initialize/session/new/prompt 指向它，验证：config.toml 无未知键、`_meta.promptTokens` 跨轮递增、
`result.usage` 为单回合、缓存命中（issue #1 的稳定 `save_dir` 路径仍成立）、`agent_thought_chunk`/
`agent_message_chunk` 形态不变。记录结果后再决定是否把推荐版本提到 3.2.0（本版只做兼容，不强制升级）。

**实测结果（2026-12-02，已在本机隔离 venv 实跑）**：

- 环境：`uv venv --python 3.12` + `uv pip install "mistral-vibe==3.2.0"` → `vibe-acp 3.2.0`。
- 单回合（`scripts/acp-smoke.mjs`，真实 `$300` 池，一次约 5k prompt）：HTTP 200，SSE 正常出
  `reasoning_content` + `content`，usage `prompt 4852 / cached 4608`；**config.toml（含
  `auto_compact_threshold` / `max_context_length`）被 3.2.0 正常接受** → C 项前提在 3.2.0 成立。
- 两回合同会话（第 2 轮输出更大，输入/输出/cached 全部单调增）：**TURN2 只报 `prompt_tokens: 98`**
  （cached 98），真实约 4900 —— **F 的少报 Bug 在 3.2.0 上实测复现**（3.1.5 同场景正常）。
- 临时把 `done` 改成 `turn.usage ?? event.result?.usage` 后复跑：**TURN2 = 4913 / cached 4736**，
  恢复正常（临时改动已 `git checkout` 还原，仓库源码未变）。
- **重要**：3.2.0 是当前最新版，`uv tool install mistral-vibe`（不带版本号）现在装到的就是 3.2.0；
  也就是**新装用户已经会踩到该少报**，F 不是“未来兼容”而是“当前必需”。

---

## 3. 当前项目审查结论

### 3.1 ECONNRESET 的真实现场（新增证据）

`app.log` 记录：

```
2026/12/02 10:51:11 gateway: codebuddy's call to group/mistral-vibe on mistral-vibe failed:
  200 after 2m31.873s: Mistral Vibe (Auto): connection lost mid-reply
  (ECONNRESET: The socket connection was closed unexpectedly. ... fetch())
2026/12/02 11:47:32 ... after 2m50.84s ... 同一错误
```

判断链：

1. 括号里的 `verbose: true ... fetch()` 是 **Bun/undici fetch** 的措辞；`vibe-acp` 是 Python，
   它断流只会变成 JSON-RPC 错误（本仓库映射为 `ACP_CLOSED` / 502），不会产生这段文字。
   **所以这两次实际走的是 `direct` 传输，不是 ACP。**
2. 2m31s / 2m50s 远未到 720s 首字节与 300s 空闲看门狗，不是插件超时。
3. 流已开始后断流不会重放（`transport.mjs` 只在首字节前重试），这是防重复计费的既定设计。
4. 关键时间线（`app.log` 实测，非推断）：
   - `10:37:07` 宿主重启，`10:37:15` 仍有 `served by vibe-acp`（ACP 正常）；
   - `10:37:29` `plugin github:zhuangzm/magpie-mistral-pool didn't load: the plugin's load
     didn't finish in 20s`（**20 秒加载超时**）；
   - 此后直到 `11:48:19` 宿主重启，**既没有任何 `served by vibe-acp`，也没有任何
     `using Platform API credits`**；
   - 两次 ECONNRESET（`10:51:11`、`11:47:32`）都落在这个空窗内；
   - `11:48:19` 重启后，`11:49:43` 起 `served by vibe-acp` 恢复。
5. 「ACP 成功行消失、但直连回落 warn 也没出现」这个组合本身就说明两件事：
   (a) 这两次几乎肯定不是 ACP（Bun-fetch 措辞 + 成功行消失），而是直接传输；
   (b) 现有日志的分级（`served by vibe-acp` 与 `tagDirect(reason)` 都只在 `acp_debug` 打开时可见，
   只有 `directAfterAcp` 的 warn 无条件）**根本不足以证明到底走了哪条路**——这正是 A+B 要补的缺口。
   高度怀疑 `10:37:29` 的加载超时让重载后的实例判定 `acp-unavailable`（或 `api-key` / 短暂额度冷却），
   整段静默直连。

结论：**这不是插件把 ACP 错误伪装成网络错误，而是 `auto` 在用户不知情时落到了直连**。
A 项负责把断流事实记清楚，B 项负责把「为什么落到直连」记清楚；两者合起来才能定位是
`vibe-acp` 探测失败、key 类型误判，还是额度冷却。

### 3.2 其他审查发现

1. `index.mjs:184` 的 `const httpFetch` 多缩进了 4 格（纯样式）。
2. `toOpenCodeModel()` 与 `resolveModelSpec()` 的上下文口径不一致（见 §2.2，本版 C 项修复）。
3. `noteRoutedEngine()` 现在靠读响应头 `x-magpie-engine` 判断：4xx/5xx 也会被算作
   「serving via」，非 `/chat/completions` 的模型列表也会误报。改为 `onRoute` 回调（B 项）。
4. ACP stderr / `ACP_CLOSED` 未脱敏（D 项）。

---

## 4. 实施项

### A（P0）传输层可归因日志 — 已改，待补测

涉及：`src/transport.mjs:123-334`、`index.mjs:87-121, 184`。

现状（已写入工作区）：

- `createTransport().fetch(url, init, { label })`，标签为 `direct` 或 `control-plane`；
- 首字节前终态失败：`<label>: request failed before headers: CODE (message)`，调用方 abort 不记；
- 流中途读失败：`<label>: stream broke mid-reply after <ms>ms (<bytes> bytes forwarded): CODE (message)`；
- 空闲看门狗：`<label>: stream idle for <ms>ms after <bytes> bytes`；
- 成功路径不新增日志，现有 `assert.deepEqual(logs, [])` 用例不受影响。

**已知中间态（审查补充）：** 工作区同时带了一个 `noteRoutedEngine` 包装（`index.mjs` loader 里读
`x-magpie-engine` 头打 info）。它有已知缺陷：非聊天请求（模型列表 / `/models`）也会把
`lastRoutedEngine` 翻成 `direct` 并打一条误导性 `serving via direct (Platform API credits)`；
错误响应（4xx/5xx）也会被算作一次路由。**这正是 B 项要删掉的同款头嗅探。** 处理方式：
A 项提交时把 `noteRoutedEngine` 相关行（`index.mjs:251-256` 的定义与 `:578-585` 的包装）
**留给 B 的 commit 一起进出**——A 只提交 transport 标签与 `createPluginFetch`/`httpFetch`
的 `label` 透传；这样 A 的 commit 不含已知缺陷，B 删嗅探时也不再需要二次变更。

待补测试（`test/transport.test.mjs`）：

1. 标签前缀出现在首字节前失败 warn；
2. 流中途 RST 产生一条 warn，含耗时/字节数/`TRANSPORT_RESET`；
3. 空闲看门狗产生 warn 且只一条；
4. 调用方 abort 不产生 warn（含首字节前与流中两种）。

### B（P0）`auto` 路由原因日志 — 用回调取代响应头嗅探

涉及：`src/auto.mjs:211-379`、`index.mjs:251-256, 546-585`。

问题：当前 `noteRoutedEngine()` 读 `x-magpie-engine`，只能知道「谁最后标了响应」，不能知道
`skipFor` 的原因；错误响应也会被记为一次路由；非聊天请求会误报。

改法：

1. `createAutoFetch({ ..., onRoute })` 新增回调；
2. 仅在 `CHAT_PATH.test(url)` 时上报：
   - `tagDirect(reason, code)` → `onRoute('direct', code)`；
   - ACP 成功（`status 2xx/3xx`）→ `onRoute('acp', '')`；
   - 回调异常吞掉，绝不影响请求；
3. `index.mjs` 维护 `lastRoutedRoute`（`engine:code`），变化时打一条 `info`：
   - `engine auto: serving via acp (Monthly Vibe)`；
   - `engine auto: serving via direct (Platform API credits; reason=acp-unavailable)`；
   - **直连成功也要按状态过滤（审查补充 #1）：`tagDirect()` 内只有 `directFetch` 返回 2xx/3xx
     才调用 `onRoute('direct', reason)`。** 当前 `src/auto.mjs` 的 `tagDirect` 没有状态检查——
     `shouldUseDirect` 命中但直连随后 402/500，或 ACP 402 回落后直连再 402，仍会打
     `serving via direct (Platform API credits)`，这正是 B 要消灭的头嗅探同款误报。4xx/5xx 不
     改变 `lastRoutedRoute`，必要时另打一条 `debug`/`warn` 级失败日志（如
     `engine auto: direct failed (402)`），**不进** info 切换日志；
   - `test/plugin.test.mjs` 补一条「直连返回 402/500 不上报 serving」用例；
4. `reason=acp-unavailable` 额外打一条 `warn`（每次不可用期只一条，恢复 ACP 后重置）：
   `engine auto: vibe-acp is unavailable; using Platform API credits. Set options.vibeAcpPath if the binary is not on the host PATH.`
5. 删除 loader 里读响应头的包装，`x-magpie-engine` 响应头仍保留（直接调用方仍可用）；

原因码沿用 `skipFor` 现有返回值：`api-surface-model` / `api-key` / `acp-unavailable` /
`acp-quota-cooldown` / `vibe-pool-exhausted`，外加 `too-large`（>32MiB 不可缓冲）与
`acp-fallback`（ACP 402/不可用后回落）。

6. `jsonErrorResponse` 分支（ACP 抛错且不回落，如 `auth` 或其他）**不要**上报 `onRoute`：错误
   响应不算「serving」，保持 `lastRoutedRoute` 不变。若要便于排错，可在该分支加一条 `debug` 级
   `engine auto: vibe-acp error (<code>)`，但**不进** info 切换日志，避免把失败当成功记录。
7. `!CHAT_PATH`（模型列表/探针）分支本身返回 `tagEngine(..., 'direct')`；`onRoute` 只在
   `CHAT_PATH` 命中时调用，因此不会因列表请求误报「serving via direct」——这正是对 A 项
   `noteRoutedEngine` 读响应头误报的修正。

**README 同步（审查补充，必做）：** B 项 commit 必须同 commit 改写 `README.md` / `README.en.md`
的「谁付钱」判据段（现为 `engine auto: ... using Platform API credits` warn + `acp_debug` 下的
`served by vibe-acp` debug 口径），改为新判据：`app.log` 中的 `engine auto: serving via …`
（info，切换时一条）+ 回落时的 warn + `acp-unavailable` 的一次性 warn。**不能等发版 commit
再改**——否则 §7 提交序列中间 5 个 commit 期间，README 描述的是已删除的行为，bisect / 升级
窗口内的用户会按不存在的日志判据排错。

### C（P1）上下文窗口整形 — 宿主先于 Vibe 压缩

涉及：`src/core.mjs:11, 271-277, 309-337, 340-412`、`src/acp/config.mjs:39-51`、
`index.mjs:229-235, 451, 601-604`。

新增共享函数（`src/core.mjs`）：

```js
export const COMPACTION_HEADROOM_TOKENS = 16_384

export function vibeWindowOf(context) {
  const maxContextLength = Number(context) > 0 ? Number(context) : DEFAULT_LIMIT.context
  const autoCompactThreshold = Math.max(4_000, Math.round(maxContextLength * 0.9))
  return {
    maxContextLength,
    autoCompactThreshold,
    advertisedContext: Math.max(
      1,
      Math.min(maxContextLength, autoCompactThreshold) - COMPACTION_HEADROOM_TOKENS,
    ),
  }
}
```

`src/acp/config.mjs` 的 `resolveModelSpec()` 改用 `vibeWindowOf(context)`，生成的
`max_context_length` / `auto_compact_threshold` 保持今天的数值，纯去重。

`toOpenCodeModel(id, entry, known, { advertiseContext = true })`：

- `raw` = catalog 的 `max_context_length` ?? 静态表 ?? 262,144；
- `childContext` = `STATIC_VIBE_MODELS[id]?.limit.context ?? DEFAULT_LIMIT.context`——必须按真实
  模型 id 查，不能用别名命中的 `known`：`resolveModelSpec(id)` 只认 `STATIC_VIBE_MODELS[id]`，
  别名（如 `mistral-large-latest`）在子进程里仍按默认 262,144 跑；
- `childBase` = `min(raw, childContext)`（子进程实际会用的上限）；
- 非 API-surface 且 `advertiseContext` 为真：`limit.context = vibeWindowOf(childBase).advertisedContext`；
- API-surface（`codestral` / `ministral` / `pixtral`）与 `engine: "direct"` 保持 `raw`，
  避免直连用户白丢 12% 窗口。

已知限制：只通过别名进入列表、静态表没有该 id 的模型，会按子进程默认的 262K 口径公布
（约 219K）。这是「宁可少报、不可多报」的安全方向；要让这类别名也拿到完整 1M，需要后续把
别名到模型规格的映射传给 `resolveModelSpec`（不在本版）。

`cloneStaticModels({ advertiseContext })` 对静态兜底列表做同样整形（默认 `true`，`engine: "direct"`
显式传 `false`）；
`loadModels({ options: { advertiseContext } })` 把开关透传给 catalog/list/fallback；
`index.mjs` 的 `modelOptions()` 设为 `engine !== 'direct'`，且 **`engine: "auto"` + whoami 判定为
API key 时不整形**（这种 key 在 auto 下本来就整段走直连，整形只会白丢窗口）；`config()` 与无 key 的
`provider.models()` 兜底在拿到 key 类型之前按 `engine !== 'direct'` 处理，随后由 `provider.models()`
按真实 key 类型刷新。

注意 `withCliAliases()`（`src/core.mjs:288-294`）会在 catalog 结果上补三个 CLI 别名：
它也必须按同一个 `advertiseContext` 整形，否则 alias 仍会报 262K 原始值。

新增逃生阀 `options.contextShaping`（默认 `true`）：显式设 `false` 时所有引擎都报原始窗口，
用于某个客户端在 927K/220K 下表现异常时的回退。`engine: "direct"` 本来就等价于关闭。

`config()`（`index.mjs:451`，`models: was.models ?? cloneStaticModels()`）也要整形：**非空
`was.models` 不能无条件沿用（审查补充 #3）**——用户从 0.2.3 升级到 0.2.4 时，宿主持久化的
`was.models` 还是旧版原始 1M 窗口，直接沿用会让 auto 入口在 `provider.models()` 重新拉取之前
仍显示 1,048,576，C 项「看起来没生效」。处理：`config()` 对非空 `was.models` 也按当前
engine / `contextShaping` **重新整形后再使用**（整形是幂等变换：raw → advertisedContext；对
已整形的列表重复变换需无害，即对 `limit.context` 已低于阈值的模型不二次扣减——实现时用
`max(context, advertisedContext(raw))` 或先还原 raw 基准再整形，二选一并写测试；**整形返回
新对象，不得原地修改宿主持久化的 `was.models`**）。同时
`provider.models()` 无 key 时返回 `provider?.models` 的路径也必须经过同一整形，不能直接透传
宿主旧列表；测试加一条「旧 raw 1M 列表进入 `config()` 后被整形为 927K」。

首次 `cloneStaticModels()` 需按 `{ advertiseContext }`（此阶段只有 engine、还没有 key 类型，按
`engine !== 'direct'` 处理）；后续 `was.models` 整形后使用，最终由 `provider.models()` 按真实
key 类型重新拉取刷新。

补充：`modelsFromCatalog()` / `modelsFromList()` 的签名要一并接收并向下透传 `advertiseContext`，
否则 `loadModels` 的开关到不了 `toOpenCodeModel()`。`toOpenCodeModel` 的 `known` 形参（别名命中）
只用于 `name`/`cost`/`output` 等，`childContext` 必须另按真实 `id` 查 `STATIC_VIBE_MODELS`。

已知限制之二：C 项的实际杠杆取决于客户端是否用 `limit.context` 决定压缩。像 codex / codebuddy
这类用**绝对** token 预算（如 `auto_compact_token_limit = 272000`）的客户端，看到 927K 也不会
改变其压缩点——C 项对它们「无害但不生效」；对按 `limit.context × 比例` 压缩的客户端才起主要作用。

预期数值：

| 模型 | 配置 max / threshold | 公布给宿主的 context |
| --- | --- | --- |
| GLM 5.3 / DeepSeek V4.1 / Large 4（1M） | 1,048,576 / 943,718 | **927,334** |
| Medium 3.5 / Vibe CLI 系列 / GLM Flash Free（262K） | 262,144 / 235,930 | **219,546** |
| 目录新增、静态表未知的非 API 模型 | 子进程按 262,144 / 235,930 | **219,546** |
| `engine: "direct"` 或 API-surface 模型 | 原始值 | 原始值 |

### D（P2）ACP 诊断脱敏

涉及：`src/acp/runtime.mjs:462-464, 475`。

- 构造时保存 `const secret = String(apiKey ?? '')`；
- 仅当 `secret.length >= 8` 时，把 stderr 调试行与拼进 `ACP_CLOSED` 的尾部里的 secret
  替换为 `[redacted]`；
- **脱敏必须在截断之前执行（审查补充 #2）：** 当前代码是先
  `String(value).slice(0, 400)`（debug 行）、先 `stderr.slice(-300)`（ACP_CLOSED 尾部）再拼
  接——若 key 跨越 400/300 字符边界，截断后的字符串做替换会匹配不到，留下 key 的前半段。
  正确顺序：先对完整 `value` 做 redaction 再截 400 写 debug；stderr 累积环（`slice(-8_192)`）
  改为对每段先脱敏再入缓冲，或在拼接 `ACP_CLOSED` 前对**完整** stderr 脱敏、再 `slice(-300)`；
- 不改变任何错误码/状态码。

测试：fake child 的 stderr 回显 `MISTRAL_API_KEY=<key>`，断言 debug 日志与 `ACP_CLOSED`
消息都不含原 key，且仍能匹配错误码；**并加一条「key 跨越 400/300 截断边界仍不泄漏」的用例**
（如 stderr 前部填 >=400 字符垫片再放 key，让 key 落在 `slice(-300)` 窗口边缘）。

（注：`fixtures/fake-vibe-acp.mjs` 目前不写 stderr。需新增 `TRIGGER_STDERR` 触发：命中用户文本时
先向 `process.stderr` 打印含 `MISTRAL_API_KEY=<key>` 的行，再关闭/报错，让 `ACP_CLOSED` 尾部携带该
stderr 片段，供脱敏断言使用。）

### F（P0）ACP 用量来源优先级 — 前向兼容 `vibe-acp` 3.2.0

涉及：`src/acp/runtime.mjs:875, 922`、`test/acp.test.mjs`。

背景见 §2.4：3.2.0 的 `PromptResponse.usage` 由「会话累计」改为「单回合增量」，而流式 `_meta`
仍是累计。`#takeTurnUsage` 假设唯一累计源，且 `done` 路径优先 `event.result.usage`，会在 3.2.0
上少报。

改法：`done` 两处改为 `turn.usage ?? event.result?.usage`（优先流式累计，缺省才用结果）；`park`
路径本就用 `turn.usage`，不变；`#takeTurnUsage` 的累计/差分逻辑保持不动。

**回归前提（审查补充观察点）：** 该优先级成立的前提是 3.1.5 的流式 `_meta` 最终值不低于
`PromptResponse.usage`（同一累计口径）。测试除「3.2.0 形态」外，再加一条「`_meta` 滞后、
`result` 为最终累计」的 3.1.5 形态（`_meta` 只报到中间值、`result.usage` 给更高终值），确认
不因优先流式而少报 completion tokens；若实测 3.1.5 两者最终同值，这条用例也锁死了未来版本
行为（`turn.usage` 用 `Math.max` 合并多帧 `_meta`，单帧偏低不会倒退，但「末帧完全缺失」的
场景需要显式覆盖）。

测试：模拟 3.2.0 —— `_meta` 给累计递增、`result.usage` 给单回合增量，断言最终 usage 等于流式累计
的差分；并在 3.1.5 形态（两者都累计）下结果不变，防止回归。

### E 文档与发版

- `README.md` / `README.en.md`：
  - 新增「上下文窗口」说明：在 `auto` / `acp` 下报给宿主的是 Vibe 压缩阈值减 16K，所以 1M
    模型显示约 927K、262K 模型显示约 220K；`engine: "direct"` 仍报原始窗口。这是为了让宿主
    先压缩；设 `contextShaping: false` 可整体回退到原始窗口；
  - `auto` 判据更新为「`app.log` 中的 `engine auto: serving via …`（info，切换时一条）+
    回落时的 warn」；
  - 排错表新增 ECONNRESET 一行：中途断流会被原样透传、不会重试；日志可区分 `direct` /
    `control-plane`，先看 reason 再决定 `vibeAcpPath` / `proxyUrl` / `engine: acp`。
- 新增 `docs/release-notes-v0.2.4.md`（按最终实现重写现草案）。
- `docs/publish.md` 更新版本、测试数、包体积、tag 范围。
- `package.json:3`、`package-lock.json:3,9` → `0.2.4`。
- push 后盯三平台 × Node 20/22/24 共 9 个 CI job。
- 发版说明提醒：宿主可能缓存模型列表，升级后要 `magpie plugin update` + 重载宿主，
  必要时在模型设置里「重新获取模型」，才能看到新的上下文窗口。
- README / release notes 增加「`vibe-acp` 3.2.0 兼容」一段：计费已按流式累计差分（对 3.1.5 与
  3.2.0 都正确），用户升级到 3.2.0 无需改插件。

---

## 5. 延期与不采纳

### 5.1 延期：ACP `session/load` 恢复（0.2.5 设计项）

目标：空闲淘汰/桥 TTL 回收后，不重放全部历史，改在原 Vibe 会话上 `session/load`，保住前缀缓存，
并规避大历史触发 `REPLAY_OVERFLOW`。

需要的状态（跨 `#reset()` 保存，按 conversation key）：

```
{ sessionId, fingerprint, knownDigests, prevDigests, reportedUsage }
```

触发条件：

- 仅当 `fingerprint` 一致、`historyPrefixIntact(knownDigests, messages)` 为真；
- `session/load` 25s 超时/失败 → 删除记录，退回现有全量重放；
- `session/load` 期间忽略回放出来的 `session/update`，只取累计 usage 作为新基线；
- `pruneSessionsDir` 必须跳过仍在 `resumable` 表中的 session id；
- 最多保留 64 条记录，超出按最旧淘汰并删存档。

风险：状态机跨 `#reset()`、多车道（`tools` / `plain`）隔离、mock 需要实现 `session/load`。
本版不动，先让 C 项把窗口口径稳定下来。

### 5.2 不采纳

| 项 | 理由 |
| --- | --- |
| RAM 自适应 `maxSessions` | 本仓库一座桥只服务一个 key，默认 8 已覆盖 4 窗口 + 压缩；改公式会动 503 契约 |
| 「账号 × 模型」失败隔离 | 多账号是 Magpie 路由组的职责；桥内只有一个 key |
| 请求/常驻双信号量 + 排队超时 | 会把即时 `MAX_SESSIONS` 变成挂起，改变宿主重试语义 |
| 历史裁剪中间件 | 改前缀会打掉 prompt cache；Magpie 已有 `history-trim` 中间件可选 |
| `whoami` 单飞缓存（`keyed_cache.py`） | `keyTypes` 已有 10 分钟 TTL / 15 秒失败重试，重复并发极少；为单飞改动 abort 传播不划算，先记录 |

---

## 6. 测试矩阵

基线：187/187（`npm test`，约 22s 自行退出）。目标：**≥ 210（两轮审查新增用例并入后的
预计 210–216）**。

| 文件 | 新增用例 |
| --- | --- |
| `test/transport.test.mjs` | 标签前缀；中途 RST warn；空闲 warn；abort 不 warn（2 条） |
| `test/plugin.test.mjs` | `onRoute` 上报 direct/acp/非聊天不上报；reason 透传；`acp-unavailable` warn 只一次；server 层 info 只在切换时打；**直连返回 402/500 不上报 serving（二轮 #1）** |
| `test/core.test.mjs` | `vibeWindowOf` 数值；1M/262K 公布值；API-surface 原样；`engine:direct` 原样；auto + API key 原样；`contextShaping:false` 原样；静态兜底与 CLI 别名整形；**旧 raw 1M 列表进入 `config()` 后被整形为 927K，且返回新对象、不改宿主原对象（二轮 #3）**；并把现有 `core.test.mjs:147` 的 `1_048_576` 断言改为 `927_334` |
| `test/acp.test.mjs` | stderr / `ACP_CLOSED` 脱敏（`fixtures/fake-vibe-acp.mjs` 加 `TRIGGER_STDERR`）；**key 跨越 400/300 截断边界仍不泄漏（二轮 #2）**；`resolveModelSpec` 数值不变；**3.2.0 形态用量来源（累计 `_meta` + 单回合 `result`）与 3.1.5 形态双覆盖**；**3.1.5「`_meta` 滞后、`result` 为终值」形态（二轮 F 观察点）** |
| `test/signin.test.mjs` | 不动 |

打包验收：`npm pack --dry-run` 仍为 21 文件（新增 release notes 不入包），体积与 0.2.3 相邻。

---

## 7. 提交顺序

1. `fix: attribute transport failures to the channel that hit them`（A；**只含 transport 标签与
   `createPluginFetch`/`httpFetch` 的 label 透传，`noteRoutedEngine` 定义与 loader 包装留给 #2**）
2. `fix: log the auto route decision instead of sniffing a response header`（B + 删除
   `noteRoutedEngine` 头嗅探 + **同 commit 改写 README 中英判据段** + 缩进）
3. `feat: advertise the context window vibe-acp actually compacts at`（C）
4. `fix: prefer the streaming usage total over the per-turn result (vibe-acp 3.2.0)`（F）
5. `fix: redact the account key from ACP diagnostics`（D）
6. `chore: release 0.2.4`（版本、README 其余段落、release notes、publish.md）

每步都跑 `npm test`；最后一遍 `npm pack --dry-run`。

---

## 8. 回归红线（施工时逐条自查）

1. `activeSignal?.aborted` 仍然原样 `throw`，**不得**压成 499/408/500 JSON；仅内部 abort 走 500。
2. 缺 CLI 仍是 `CLI_NOT_FOUND` / 500；`auto` 仍识别 `ACP_UNAVAILABLE_CODES` 四码，不改 503。
3. `x-magpie-engine` 响应头继续设置（网关会丢，但直连调用方与测试依赖它）。
4. `REPLAY_OVERFLOW` / `IMAGE_BUDGET_EXCEEDED` / `CONTEXT_WINDOW` 仍不回落 `$30` 池。
5. `noteRoutedEngine` / `onRoute` 回调异常绝不能冒泡到请求路径。
6. `engine: "direct"` 的模型列表不得被整形（保持原始 context）。
7. 不新增 npm publish、不改用户 `plugins.json`、不动 12/1 之后的额度结论。
8. 日志只在「首次/切换」打，避免每请求刷屏；测试断言条数。
9. `done` 用量以流式累计 `turn.usage` 为准；3.2.0 的单回合 `result.usage` 不得再被当累计二次相减
   （F 双形态回归必须锁死；`park` 路径继续用 `turn.usage` 不变）。

---

## 9. 待审方拍板

1. **C 项是否按「auto/acp 整形、direct 原样」落地？** 这是本计划影响面最大的一项，预计宿主
   看到的 1M 模型会变成 927K。若希望更保守，可先只对 `engine: "acp"` 整形，`auto` 暂缓一版；
   已提供 `options.contextShaping: false` 作为逐入口回退。
2. **B 项的 `acp-unavailable` warn 是否可接受每轮不可用期一条？** 若希望完全安静，可降为 info。
3. **D 项脱敏阈值 8 字符是否合适？** 真实 key 远长于 8，测试 key 也 >8。
4. **ECONNRESET 是否确认「只做观测、不做流中途重试」？** 本计划按此执行。
5. **`session/load` 是否确认排到 0.2.5？** 本版不写实现。
6. **`vibe-acp` 3.2.0 怎么处理？** 冒烟已跑通并**实测复现少报 Bug**（TURN2 `prompt 98` vs 真实
   ~4900；F 临时修复后 `4913`）。由于 3.2.0 已是 `uv tool install mistral-vibe` 的默认最新版，
   **F 属 0.2.4 必做**，落地后 3.1.5 与 3.2.0 都应支持。是否把 README 的“推荐版本”措辞提到
   3.2.0 只是表述层问题，请你确认。

---

## 10. 本轮自审记录

1. **上下文整形的基准已纠正**：最初按「别名命中的 `known`」计算，会让
   `mistral-large-latest` 一类别名公布 927K，而子进程 `resolveModelSpec(id)` 实际仍按 262K
   运行。定稿改为按真实 `id` 查 `STATIC_VIBE_MODELS`，并明确「宁可少报」的已知限制。
2. **CLI 别名漏整形已补上**：`withCliAliases()` 会在 catalog 结果上补三个 262K 的 CLI 模型，
   若不一起整形，会出现同一列表两种口径；计划已要求同步处理并加测试。
3. **auto + API key 的回归已拦住**：这类 key 在 auto 下整段走直连，不应被 ACP 口径整形；
   `provider.models()` 按 `info.keyType === 'api'` 跳过整形，`config()` 在拿到 key 类型前
   先按引擎整形、随后由真实列表刷新。
4. **与 v0.1.2–v0.2.3 的契约逐条对照**：abort 原样重抛、`CLI_NOT_FOUND/500`、
   `x-magpie-engine`、`REPLAY_OVERFLOW`/`IMAGE_BUDGET_EXCEEDED`/`CONTEXT_WINDOW` 不回落
   `$30` 池，均未改动；见第 8 节。
5. **ECONNRESET 证据链**：错误文本含 Bun fetch 措辞，排除 ACP；2m31s/2m50s 未到看门狗，
   排除插件超时；中途断流不重试是既定防重复计费策略。结论与 `app.log` 11:48 重启后
   `served by vibe-acp` 恢复一致。
6. **剩余未闭合点**：`acp-unavailable` 的真实触发面（宿主 PATH / `homedir()` / 20s 加载超时）
   需要 A+B 上线后的 info/warn 实测确认；本计划不猜测性改探测逻辑。
7. **ECONNRESET 时间线已抓实（本轮新增）**：实测最后一条 `served by vibe-acp` 是 `10:37:15`，
   `10:37:29` 出现 20s 加载超时，`10:51:11`/`11:47:32` 两次 ECONNRESET 都落在「成功行与回落
   warn 双缺失」的空窗内，`11:49:43` 才恢复——「成功行消失 + 无回落 warn」这一矛盾本身就是
   现有日志不足以归因的证据，A+B 正为此而做。
8. **pi 头寸差异是刻意的**：`pi-mistral-pool` 用 `16_000`，本计划取 `16_384`（更保守 4K），
   不追求与之逐字节一致。
9. **vibe-acp 3.2.0 计费语义变更（本轮新增，重要）**：`git diff v3.1.5 v3.2.0` 显示
   `PromptResponse.usage` 从「会话累计」改为「单回合增量」，而流式 `_meta` 仍累计；本机安装版
   3.1.5 的 `_usage` 确为原始累计。`#takeTurnUsage` 优先 `event.result.usage`，若不改会在 3.2.0
   上跨轮少报 → 记为 F 项（`turn.usage ?? event.result?.usage`）+ 双形态回归，并在 §2.4 给出
   隔离冒烟流程；本版不强制升级。
10. **3.2.0 用量 Bug 已实测坐实**：隔离 venv 装 `vibe-acp 3.2.0`，单回合 HTTP 200 / usage 4852
    正常、config.toml 被接受；两回合单调增时 TURN2 仅报 `98`（真实 ~4900）复现少报；临时改为
    `turn.usage ?? event.result?.usage` 后 TURN2=4913。临时改动已还原、源码未动。因 3.2.0 是当前
    默认最新版，F 列为 0.2.4 必做项。
11. **A/B 提交边界已收紧（本轮审查补充）**：A 项提交不含 `noteRoutedEngine`（其头嗅探对非聊天
    请求与错误响应都会误报），定义与包装整体留给 B 的 commit；B 删嗅探的同时必须同 commit 改写
    README 中英判据段，避免提交序列中间态出现「文档描述已删除行为」的窗口。
12. **F 的回归面已核清（本轮审查补充）**：现有 187 条测试对 F 预计零影响——fixture 的 ok 路径
    `_meta` 与 `result.usage` 数值相同（优先级反转中性）；`TRIGGER_SLOW` 只发 `result`（`??`
    正确回退）；`TRIGGER_TOOL` 的用量断言走 park 路径（本就用 `turn.usage`）。F 只需新增
    3.2.0 形态用例，无需修改既有断言。
13. **C 与 replay 预算的交互已评估（本轮审查补充）**：窗口整形让宿主更早压缩、重放文本更短，
    对 4 MiB replay 预算实际是缓解而非加剧；但建议 C 的测试矩阵补一条「927K 模型典型长会话不
    触发 413」的边界用例，锁定组合行为。README 上下文段落需预告「可用上下文显示值变小是预期
    行为，不是 bug」，避免用户误报。
14. **二轮外部审查四点已并入（本轮修订）**：(a) `tagDirect` 增加直连 2xx/3xx 状态过滤，402/500
    不上报 `serving via direct`，补「直连返回 402/500 不上报」用例；(b) D 项脱敏先于截断执行
    （debug 行 400 字符、ACP_CLOSED 尾部 300 字符边界都要覆盖），加跨边界不泄漏用例；
    (c) `config()` 对非空 `was.models` 重新整形（幂等、不二次扣减）而非无条件沿用，防 0.2.3→0.2.4
    升级残留 1M 窗口，`provider?.models` 透传路径同样整形；并同步在 release notes 写明升级后需
    重新获取模型列表；(d) §2.2 的 `issuedIds` 死字段已改回 `prevDigests`。另为 F 补「`_meta`
    滞后、`result` 为终值」的 3.1.5 形态回归用例。

