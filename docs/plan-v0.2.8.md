# v0.2.8 实施计划

状态：**二轮审查修订已并入，待施工**。本文不含任何已实施改动；施工按 §4 提交顺序逐步落地。
本轮并入审方四项修订（详见 §6 修订记录第 3 条）：W-2 effort 兜底、§5 兼容门对齐、
session-map 并发串行化、W-5.1 鉴权码表拆行（问题④经三轮复核修正，见 §6 修订记录第 3 条）。
基线：`v0.2.7`（`0177df7`），`npm test` 250/250，`npm pack` 22 文件 / 99.5 kB。
依据：`docs/analysis-2026-12-08.md` §7（候选清单）、§8（四项拍板）。

---

## 0. 决策落定（分析文档 §8 四项，按建议采纳为默认）

| # | 决策 | 采纳 | 本计划的落实 |
| --- | --- | --- | --- |
| ① `clientInfo.name` 伪造 | **拒**（`runtime.mjs:544` 现为如实上报 `{ name: 'magpie', ... }`，保持） | `rewind/to` 不做（P3-1）；P1-2/P1-3 全部走协议内原语，无需 messageId |
| ② `variants` 是否发 | **发** | W-1；形状对齐宿主 `host-223444becd7e.js:2293`（`m.variants ?? was?.variants ?? {}`）与社区 `index.mjs:233-237`（`{ low: {}, none: {} }` 形状，`off` 映射 `none`） |
| ③ installer 抬 3.2.1 | **暂不** | 不动 `src/acp/install.mjs`；用户要 3.2.1 自己 `uv tool install`，查找顺序用户副本优先（v0.2.6 own-last） |
| ④ `session/load` 排 P1 | **排，但施工顺序放最后** | W-3；它是唯一动 `#open()` 主链路的项，放在 W-1/W-2 验证通过之后 |

前提重申：3.2.0 与 3.2.1 的 ACP 面**只增不减**（分析 §5.1），下列原语在两个版本都可用；
所有新路径都以 `initialize` 返回的能力位为门，能力位缺失时行为与 v0.2.7 逐字节一致。

---

## 1. 范围

**做**：W-1 `variants` + `x-magpie-effort` + `configOptions` 收割；W-2 换 effort / 换工具不再杀子进程；
W-3 桥回收后 `session/load` 接回落盘会话；W-4 目录就绪等待；W-5 计费口径文案 + `MODEL_DENIED`（带前置探测）；
W-6 文档代理端口备注。

**不做**（§3 详列）：协议更换、direct 注入 attribution、`clientInfo` 伪造、常驻进程池、`rewind/to`、
`session/fork`、installer 版本抬升、任何 v0.1.2–v0.2.7 已关闭问题的重开。

---

## 2. 分项设计

### W-1（P1）：发 `variants`、读 `x-magpie-effort`、收割会话 `configOptions`

#### W-1.1 现状锚点（已核对）

- 模型形状只发 `reasoning: boolean`（`src/core.mjs:273-289` `staticModelOf`），`variants` 未发；
  宿主渲染点在 `host-223444becd7e.js:2293` / `:2766`，缺省 `{}`。
- 入参只读 body 的 `reasoning_effort` / `reasoning.effort`（`src/acp/openai.mjs:50`），不读
  `x-magpie-effort` 头；宿主已把它列入 `MAGPIE_ONLY` 头并在转发上游前剥除（`host:767` / `:769-783`），
  即头会到达插件 `fetch`，社区在 `index.mjs:215` 同样读它。
- 档位表硬编码：`src/acp/config.mjs:26-38`（`THINKING` + `DEFAULT_THINKING`），
  `resolveEffort`（`:57-76`）就近取档。
- `session/new` 响应目前只取 `sessionId`（`src/acp/runtime.mjs:546-557`），
  `configOptions` 被丢弃；`initialize` 响应整体被丢弃（`:541-545`）。
- `onNotification` 只在 `conv.turn` 存在时转发 `session/update`（`runtime.mjs:519-521`）。

#### W-1.2 设计

1. **能力位收割**：`#open()` 保存 `initialize` 响应的 `agentCapabilities`（`loadSession`、
   `sessionCapabilities.close` 等）到 `conv.capabilities`（W-2/W-3 复用；wire 为 camelCase，见
   `agent.py:673-695` 的 `AgentCapabilities(load_session=..., session_capabilities=...)`）。
2. **会话档位收割**：`session/new` 响应与 `session/update` 通知里的 `configOptions`（社区证据：
   `relay.mjs:641` / `:526`）保存到 `conv.configOptions`；从中取
   `option('thinking').options.map(x => x.value)` 作为该会话模型的**实测档位**，写入桥级缓存
   `this.offeredThinking: Map<model, string[]>`（key 用 `conv.model`）。
3. **variants 输出**：`index.mjs`（仓库根，非 `src/`；本计划所有 index.mjs 行号均指根
   `index.mjs`）的 `provider.models` 在既有 `loadModels` 结果上叠加
   `variants`（不进 `src/core.mjs` 的形状函数，避免污染静态/目录两条路径的纯度）：
   - 档位来源优先级：`offeredThinking.get(id)` → `THINKING[id]`（经 `resolveStaticModel` 归一化别名）→ 无；
   - 形状：`Object.fromEntries(levels.filter(l => l !== 'off').map(l => [l, {}]))`，
     含 `off` 时补 `none: {}`（对齐社区 `index.mjs:233-237` 与宿主 `:2766` 的 `Object.keys(m.variants)`）；
   - 无档位的模型**不发** `variants`（宿主 `:2293` 缺省 `{}`），**绝不编造**（分析 §7 P1-3 红线）。
4. **effort 头**：`#chat(request, headers, signal)`（`runtime.mjs:211`，headers 已在 `:208` 传入）中
   `effort = resolveEffort(headerEffort || request.effort, levels)`，其中
   `headerEffort = (headers.get('x-magpie-effort') || '').trim()`，`none` 映射 `off`；
   档位表用 `offeredThinking.get(model) ?? spec.thinkingLevels`。
5. **收割进 variants 的时机**：`provider.models` 每次调用都尝试读当前桥（`acpFor(key)`，无桥或
   未收割则回退静态表）——模型列表是控制面，拿不到实时档位时**宁可少报**。

#### W-1.3 验收

- `/models` 对 `mistral-medium-latest` 等含 `variants`，与桥收割的 `configOptions` 一致；
  无桥时与 `THINKING` 表一致（回落测试）。
- 只带 `x-magpie-effort: high` 头、body 无 `reasoning_effort`，档位生效（fixture 断言
  `set_config_option`/TOML 路径收到 high）；`none` 头映射 `off`。
- body 与头同时存在时**头优先**（宿主 UI 的显式选择压过客户端默认值）。
- `session/update` 推送新 `configOptions` 时桥级缓存刷新（fixture 用第二条通知断言）。

### W-2（P1）：换 effort / 换工具不再杀子进程（`set_config_option` + `session/close`）

#### W-2.1 现状锚点（已核对）

- fingerprint 含 `{ system, tools, model, effort }`（`runtime.mjs:236-241`）；任一变化 →
  `#planPrompt` 判 `rebuild`（`:442-445`）→ `#reset(conv)` + 重新 spawn + 整段重放（`:269-274`）。
- effort 写进 spawn 级 TOML（`config.mjs:158`、`:195` `thinking = ...`），会话期不可变；
  tools 同样在 spawn 时经 MCP server 注入（`#open` `:546-554` 的 `mcpServers`）。
- `session/set_config_option` wire：`{ sessionId, configId: 'thinking', value }`，响应回
  `configOptions`（社区 `relay.mjs:682`；服务端 `agent.py:1398-1399` `set_thinking(level)`）。
- `session/close` wire：`{ sessionId }`，10 s 超时，错误可吞（社区 `relay.mjs:632`）。

#### W-2.2 设计

门：`conv.capabilities?.sessionCapabilities?.close` 为真且会话 `configOptions` 提供 `thinking`
选项时，才启用会话内变更；否则保持 v0.2.7 的 4 字段 fingerprint 与重建路径，**行为不变**。

启用时（按序，插在 `:268` plan 计算之前）：

1. **fingerprint 收敛为 `{ system, model }`**（model 变化仍重建：TOML 只注册单模型，`config.mjs:190-199`；
   system 变化仍重建：system 是会话身份的一部分）。`conv.tools` / `conv.effort` 单独存在
   Conversation 上，参与下面的就地变更判断。
2. **tools 变化**（`JSON.stringify(conv.tools) !== JSON.stringify(request.tools)`）：
   同进程 `session/close` + `session/new`（带新 `mcpServers`，新 `tenantKey`），
   `conv.reportedUsage` 归零 `{ inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, steps: -1 }`
   （新会话累计从零起，与 `#reset` 的 `runtime.mjs:1082` 同口径），plan 强制整段重放
   （软重放注释块，`turn.mjs:28` 的 `SOFT_REPLAY_NOTE`）。
   **effort 兜底（二轮问题①）**：close+new 后新会话继承的是 spawn 期 TOML 里的旧 thinking；
   若本请求的 effort ≠ `conv.effort`（tools 与 effort 同请求变化时，第 3 步会因「tools 未变」
   被跳过、新档位被静默丢弃），须在 `session/new` 成功后补发一次
   `session/set_config_option('thinking', level)` 并同步 `conv.effort`。补发同样以能力位为门
   （`conv.configOptions` 提供 `thinking` 选项），失败按第 4 条口径处理。
   说明：这条只省 spawn（约 3 s Python 冷启动），缓存必冷，属次要收益；若实现复杂度超预期，
   可降级为保持重建路径（记入发布说明）。
3. **effort 变化**（`conv.effort !== effort` 且 tools 未变）：
   `session/set_config_option('thinking', level)` 就地改档，**不重建、不重放**，后续走正常
   continuation（`#planPrompt` `:435-440` 只发增量）。这是本项的主要收益。
4. `conv.effort` / `conv.tools` 在变更成功后同步更新；`set_config_option` 失败按
   `#isFatal` 既有口径处理（`PROVIDER_ERROR` 仍 fatal，不引入新错误类）。
5. **不迁移 model**：施工时不得顺手把 model 也移出 fingerprint（分析 §7 P1-2 已明确）。

#### W-2.3 验收

- 同 `x-session-id` 下 `reasoning_effort` high → low：子进程 PID 不变、spawn 计数不增、
  无重放（fixture 断言 prompt 只含新消息）。
- tools 变化：同 PID、`session/close`+`session/new` 各一次、整段重放一次。
- tools 与 effort 同请求变化：close+new 一次 + `set_config_option` 一次、新档位生效、PID 不变
  （二轮问题①的回归锁）。
- 能力位缺失（fixture 不广告 `sessionCapabilities`）：effort/tools 变化仍走 v0.2.7 的
  重建路径（回归锁）。
- `session/close`+`session/new` 后首轮 `prompt_tokens` 为该轮真实值（基线归零生效）。

### W-3（P1）：桥被回收后 `session/load` 接回落盘会话

#### W-3.1 现状锚点（已核对）

- `#open()` 无条件 `session/new`（`runtime.mjs:546-557`）；桥被 `bridgeTtlMs`（30 min，
  `src/acp/pool.mjs:30`）或宿主重启回收后，下一次请求只能整段重放，超 4 MiB 撞 `REPLAY_OVERFLOW` 413。
- 会话本就落盘：TOML `save_dir` 指向稳定 per-key 目录（`config.mjs:180`，`stableSessionsDir`
  `:96`），v0.1.2 起跨子进程命中前缀缓存靠的就是它。
- `session/load` wire：`{ cwd, sessionId, mcpServers }` → 服务端回放整段历史为
  `session/update`、**补一次累计 `usage_update`**、响应 `{ modes, configOptions, fieldMeta }`
  （3.2.1 checkout `agent.py:740-800`；本机 `%APPDATA%\uv\tools` 安装副本为 **3.2.0**、
  行号 `:749-787`——agent.py 行号随版本漂移，施工以 3.2.1 checkout 为准）。
- 补充锚点（三轮复核）：`_create_session` 的 except 块在 load 之前就把确定性 not-found 抛成
  `SessionNotFoundError`（`agent.py:828-831`，`ProtocolErrorCode.NOT_FOUND` +
  `ResumeSessionIntent`）——缺口 A「-32602 + data.session_id 删条目」的判据在
  `_create_session` 层即可命中，比 load 回放更早一层。
- 我们 `onNotification` 只在 `conv.turn` 存在时转发（`runtime.mjs:519-521`），
  `turn.mjs` 的 `onUpdate` 对未知 kind 直接 return → 回放通知天然被丢弃。

#### W-3.2 分析文档未覆盖的两个设计缺口（本计划补齐）

**缺口 A：桥重启后 `sessionId` 从哪来。** `conv.sessionId` 只在内存里，桥一回收就没了。
方案：新增插件侧持久映射，per-key JSON 文件
`<base>/<keyId16>/session-map.json`（与 `sessions/` 同层，不进 vibe 的 save_dir），
条目形状（真实文件为标准 JSON 双引号，此处用单引号示意）：

```
{ '<conversationKey>': { sessionId: '...', digests: ['sha256...'], updatedAt: 1733640000000 } }
```

- 写入时机：每轮 turn 成功结算后（`runtime.mjs:306-307` 更新 `knownDigests` 处），
  原子写（临时文件 + rename），条目带全量 `digests`（即 `knownDigests`）。
- 读取时机：`#open()` 中 initialize 之后，conv 为全新（无 `sessionId`）且映射有该
  conversationKey 的条目时尝试 `session/load`。
- 修剪：写文件时顺手按 `sessionRetentionDays`（复用 `#maybePruneSessions` 的既有配置，
  `runtime.mjs:1144+`）剔除过期条目；`session/load` **确定性失败**（会话文件已被 GC /
  not-found 类错误）时删除条目。
- 并发：一个 key 一座桥，但**一座桥同时服务多个 conversationKey**（parked 会话、并发回合），
  「单写者」假设不成立（二轮问题③）：临时文件 + rename 只保证单次写不撕裂，不保证读-改-写
  不丢条目——两会话并发「读旧文件 → 各改各条目 → rename」时，后写者抹掉先写者刚写入的条目，
  恰丢刚要接回的 sessionId。写入须挂桥实例的 promise 链串行化（`this.#mapWrites =
  this.#mapWrites.then(write)` 的单写者队列形态）；写失败仅 debug 日志，不阻断请求。
  并发落盘不丢条目入验收（§5）。

**缺口 B：基线是「从累计收割」还是「归零」——分析文档 §7 P1-1 写的归零是错的。**

`session/load` 会把**整个已加载历史**计入会话累计；首轮 `_meta.promptTokens` ≈
已加载历史 + 本轮新增。若按分析所写先归零 `reportedUsage`，首轮差分 = 整个会话大小，
客户端会看到虚高的 `prompt_tokens`——与我们温热续跑路径「只报增量」的既有语义
（`#planPrompt` continuation，`:435-440`）不一致。正确做法：

1. `session/load` 期间挂一次性通知收割器（`conv.turn` 尚不存在，不影响常规转发），
   取**最后一次**累计 `usage_update` 的 `_meta`（`promptTokens/completionTokens/cachedTokens/steps`）
   作为 `conv.reportedUsage` 基线；
2. 收割不到累计值（老版本不发、形状不符）→ **放弃 load，回落 `session/new` + 整段重放**
   （即 v0.2.7 行为）——零基线会虚报，宁可不走。

#### W-3.3 设计

`#open()` 在 initialize（已保存能力位，W-1.2）之后：

1. 能力门：`agentCapabilities.loadSession` 为真才继续；否则 `session/new`（不变）。
2. 取映射条目；`historyPrefixIntact(entry.digests, split.messages)` 校验客户端 transcript
   与落盘会话一致——**客户端 transcript 永远是权威**（压缩/编辑导致前缀不匹配 → 回落
   `session/new` + 重放，与今天一致）。
3. `session/load`（`cwd` = 本 runner 的 workDir，`mcpServers` = 当前工具集，同 `session/new`
   的拼装 `:546-554`），通知收割器按缺口 B 播种基线。
4. 成功后：`conv.sessionId` 沿用**原会话 id**（load 不换 id）；`conv.knownDigests` =
   当前全量 transcript digests（下一轮直接续跑增量）；`conv.fingerprint` = 本轮 fingerprint；
   `conv.configOptions` 从 load 响应收割（W-1.2 同路径）；plan 走 continuation（只发新增消息）。
5. 失败（任何一步）：debug 日志一条，回落 `session/new` + 整段重放，**不污染
   `knownDigests` / 映射**（除确定性 not-found）。
6. `#isFatal`、`mapError`、车道隔离、parked/orphan 机制全部不动。

#### W-3.4 验收

- 桥 `dispose()` 重建后同 conversationKey 请求：`session/load` 被调用、未发 `session/new`、
  无整段重放（prompt 只含新增消息）。
- 首轮 `prompt_tokens` 为本轮增量（基线播种生效），不是全会话大小。
- 前缀不匹配（模拟客户端压缩）：回落 `session/new` + 重放，映射条目保留。
- 确定性 not-found：条目删除，回落 `session/new`。
- 回放通知不进入任何 turn（既有 `onNotification` 守卫回归）。
- 无能力位（fixture 不广告 `loadSession`）：行为与 v0.2.7 一致。
- 工具经 load 后仍路由到**新桥**的 URL（load 重新注册 mcpServers 的验证，fixture + 真机）。

### W-4（P2）：目录就绪等待（`hasCatalog` / `waitCatalog`）

#### W-4.1 现状与收益

- `session/new` 响应的 `configOptions` 可能在账号目录下载完成前**缺 thinking 档位**
  （社区注释：`relay.mjs:656-660`「vibe-acp 在首个 session/new 后几秒才下载目录」）；
  缺档位时 W-1 只能回落静态 `THINKING` 表。
- 社区实现：`hasCatalog` 读 `<vibeHome>/model_catalog_cache.json` 按
  `hash(apiKey).slice(0, 32)` 查 `payload`（`relay.mjs:751-758`）；`waitCatalog` 250 ms 轮询到
  截止（`:762-768`）。
- 我们的 `vibeHome` 是 per-conversation runner 下的 `vibe_home`（`runtime.mjs:464`），
  目录缓存文件落在那里，per-conv 即可读。

#### W-4.2 设计（刻意收窄）

只做一件事：`session/new` 响应缺 thinking 档位时，`waitCatalog` 最多等 15 s
（对齐 Vibe 的 `MODEL_CATALOG_FETCH_TIMEOUT_S`）；期间 `session/update` 推来 `configOptions`
（`relay.mjs:526` 同款）即提前结束。超时则**静默回落 `THINKING` 表**，不报错、不重试请求。
不做会话级模型切换、不做目录枚举——我们的模型由 TOML 预注册（`config.mjs:190-199`），
不依赖目录选择。

#### W-4.3 验收

- fixture：`session/new` 先不给档位，稍后 `session/update` 推档位 → 桥收割到实测档位。
- fixture：始终不给档位 → 等待窗口（测试中缩短）过后回落静态表，请求正常完成。
- 施工注意：目录文件按账号分桶（`hash(apiKey).slice(0, 32)` 为键，W-4.1 社区锚点），轮询只查
  当前 key 的桶；档位真值仍以 `session/update` 推来的 `configOptions` 为准，文件存在性只是
  提前结束等待的辅助信号。

### W-5（P2）：`MODEL_DENIED` 独立分类 + 计费口径文案

#### W-5.1 前置探测结论（本轮实测 mistral-vibe 3.2.1，施工判据以此为准）

分析 §6.1 要求「先探测真实 message/code 再定判据，不要拍脑袋写正则」。实测基于 3.2.1
源码 checkout（`D:\workspaceAI\mistral-vibe`，commit 0634fdb8）；注意本机
`%APPDATA%\uv\tools\mistral-vibe\...` 的安装副本实为 **3.2.0**（installer 钉的版本），
两版在 `INVALID_API_KEY` 上有分叉（见表）。wire 形态如下：

| 语义 | JSON-RPC code | data | message | 对应处理 |
| --- | --- | --- | --- | --- |
| 账户级额度耗尽（`USAGE_LIMIT`）与单模型支付拒绝（`model_billing_denied`，harness 的 payment refusal） | -31001 | `{ provider, model, reason: 'usage_limit', resetAt? }` | "You're out of Vibe allowance. It resets on ..." | **两者在 wire 上完全同形**（`exceptions.py:222-244` 的 `_USAGE_LIMIT_CODES` 与同一 match 臂），只能靠本地 billing 交叉核对区分 |
| 真·provider 限流（`RateLimitError`） | -31001 | `{ provider, model }`（无 reason） | "Rate limit exceeded for ..." | 维持 passthrough |
| `set_config_option` 拒模型 / 拒档位 | -32602 | — | app server 原文（"refuses a model it does not offer" 类，无稳定文案） | 归 W-2 的失败回落路径，不做独立分类 |
| `INVALID_MODEL`（3.2.1 `exceptions.py:309-310` 独立臂；3.2.0/3.2.1 恒定 -31002） | -31002 | — | app server 原文 | 模型名无效，维持既有映射 |
| `TurnErrorCode.INVALID_API_KEY` 回合内，**403-forbidden 特例**（`_is_forbidden_turn_error` `exceptions.py:245-253`：reason 为 http_forbidden 或 completion_unauthorized + status 403；特例臂 `:303-304`，**仅 3.2.1+**） | -31002 | — | app server 原文 | 403 拒账户/层级/key 权限范围，重登录无用，维持既有映射 |
| `TurnErrorCode.INVALID_API_KEY` 回合内，**其余常态**（缺省臂 `:305-306`，**仅 3.2.1+**） | -32000 | — | app server 原文 | `UnauthenticatedError`；key 失效常态。**3.2.0（installer 钉的版本）无此分叉**：`:272-273` 合并臂恒走 -31002 |
| 协议级 `UNAUTHORIZED`（app-server `ProtocolErrorCode.UNAUTHORIZED`，`agent.py:822-827` `_create_session` 的 except 块，缺 provider key 时在 `from_public_error` **之前**抛出） | -32000 | —（`for_provider` 只拼 message，`exceptions.py:69-74`） | "Missing API key for X provider."（OIDC 场景为 "Sign in to Mistral to continue."） | `UnauthenticatedError.for_provider`；排鉴权问题时 -32000 与 -31002 两条路径都要查（三轮复核修正锚点） |
| `SessionNotFoundError` | -32602 | `{ session_id }` | "Session not found: <id>" | W-3.2 缺口 A「确定性 not-found」的判据来源 |

两条推论：

1. **wire 上没有独立的 MODEL_DENIED 码**。区分只能靠本地交叉核对：`poolStates`
   （index.mjs:255，`ACP_POOL_STATE_TTL_MS` = 5 min，auto.mjs:11）里 `vibeExhausted === false`
   时，`-31001 + reason:'usage_limit'` 只可能是「该模型无权」，而非「池耗尽」。
2. **顺带暴露一个既有盲区**：`mapError`（turn.mjs:277）把所有 -31001 标为 `RATE_LIMIT` 429 →
   `classifyAcpError` 落 passthrough `'other'`。3.2.x 下「Vibe 池真耗尽」也走这条路，不冷却、
   不回落——与 auto 的设计意图相悖。v0.1.12 拍板的「429 不回落」针对真·限流，该语义由
   **无 reason** 的 -31001 继续承担。3.1.5 的 `UsageLimitError` 是否携带 data 未实测：改动对
   无 reason 的 -31001 一律维持 `RATE_LIMIT`，3.1.5 若不带 reason 则行为与 v0.2.7 逐字节一致（安全阀）。

#### W-5.2 设计

1. **`mapError` 读 `rpc.data`**（turn.mjs:273-277）：`AcpError` 增加可选 `data` 透传；-31001 且
   `data.reason === 'usage_limit'` → 新 code `USAGE_LIMIT`、status 402；无该 reason 维持
   `RATE_LIMIT` 429。其余映射零改动。
   行为变化声明（进发布说明）：3.2.x 下 Vibe 池耗尽从「429 passthrough 不回落」回到
   「402 quota → 冷却 + 回落 direct」，即 auto 引擎的设计意图。
2. **`classifyAcpError` 第四类**：签名扩为 `classifyAcpError(error, ctx = {})`（向后兼容，既有单参
   调用与测试不变）。新分支插在 `status === 402` 检查之前：`code === 'USAGE_LIMIT'` 时，
   `ctx.vibeExhausted === false && error.data?.model` → `'model_denied'`；否则 → `'quota'`
   （billing 不可得时保守按耗尽口径，走既有 onQuotaExhausted + 回落）。
3. **auto 层消费**（auto.mjs:428-440 catch 分支）：`kind === 'model_denied'` → 不回落 direct
   （pi 口径：换模型 / 换账号，不动 $30 池）、不杀桥（会话本身健康）、回调新 `onModelDenied?.(error)`、
   返回 typed 错误：status **403**（建议值，见下）、code `MODEL_DENIED`、message 指引
   「该账号无权使用此模型；请切换模型或账号」。
   快路径：`modelFromBody(body)`（auto.mjs:405）之后、`shouldUseDirect` 之前加 `deniedFor?.(model)`
   检查——命中冷却直接返回同一 typed 403、route reason `model-denied`，不再 spawn 子进程。
   注意不能塞进 `skipFor`（index.mjs:577-590，其语义是「转 direct」）。
4. **冷却存储**（index.mjs）：`modelDeniedUntil: Map`，key 为 `${key}:${normalized}`
   （normalized 经 v0.2.5 的 `resolveStaticModel` 别名归一，wire 的 `data.model` 与请求 model
   都过它），TTL 30 min（对齐 pi 表）；`setBounded` 复用既有容量上限。`engine: 'acp'` 入口
   不接冷却记账（typed 403 照常透传），多 key 路由由宿主侧完成。
5. **produced === false 前提**：model_denied 判定只发生在 `bridge.fetch` 整体抛错的 catch 分支，
   天然无产出；写为测试断言而非运行时检查。
   注：`produced` 是 pi 侧概念，本仓 `auto.mjs` 无此符号（grep 为空），测试以「catch 分支返回
   typed 403 且 directCalls === 0」的形式表达。
6. **计费口径文案**（只改文案不动计费，分析 §4.3）：
   - `poolForKeyType`（billing.mjs:16-18）保留作 `usageFromBilling`（:174）的兜底；新增
     `poolForEngine(engine, keyType)`：`engine === 'direct' || keyType === 'api'` → `api_budget`，
     否则 `vibe_budget`。
   - `index.mjs:541-543` 非 auto 分支改传 `poolForEngine(engine, info.keyType)`：direct 条目卡片
     主窗口从 `vibe_budget` 改讲 `api_budget`——12-01 后 direct 请求实际扣 $30 池，现状文案讲错。
   - acp 分支显式传 `poolForEngine('acp', ...)`；auto 分支维持 `selectAutoCountingPool` 不变。
   - README 双语「计费」节补一句：direct 条目按 Platform API credits 计费，ACP / auto 条目按
     Monthly Vibe 计费。

微拍板（无异议按建议执行，审方可改）：MODEL_DENIED 响应 status 用 **403**（语义准确：有身份、
无权限；备选 400），code 固定 `MODEL_DENIED`；冷却 TTL **30 min**（pi 同款）。

#### W-5.3 验收

- mapError：-31001 + `data.reason:'usage_limit'` → `USAGE_LIMIT`/402；-31001 无 reason →
  `RATE_LIMIT`/429。既有「rate limit 不回落」用例的 fixture 若直接构造 `AcpError('RATE_LIMIT')`
  则不受影响；若经 mapError 走 -31001 且带 reason，允许微调 fixture（提交说明记录）。
- classifyAcpError：`USAGE_LIMIT` + `{ vibeExhausted: false }` + data.model → `'model_denied'`；
  `{ vibeExhausted: true }` 或缺 ctx → `'quota'`。
- auto：model_denied 不回落（directCalls === 0）、typed 403 + code、onModelDenied 记录冷却；
  冷却期内同模型直接 403 且 fixture 断言未 spawn / 未发 session/new；其他模型与 30 min 后恢复尝试；
  `disable_acp_fallback` 开启时行为一致。
- 计费：direct 条目 usage 主窗口 = `api_budget`；auto / acp = `vibe_budget`（既有 auto 断言
  核对后同步，direct 相关既有断言按新口径修改）。

### W-6（P2）：文档代理端口维护备注

- 事实（`git grep` 实测）：仓库仅 3 处残留 10090——`docs/plan-v0.2.4.md:111`、
  `docs/plan-v0.2.5.md:138`、`:221`，均为历史记录；`docs/publish.md` 无代理字样；
  源码与 README 零残留。本机代理 2026-12-08 起 7890（分析 §1）。
- 设计：不重写历史文档原文，三处行尾追加括号注记（指向分析 §1）；`docs/publish.md` §1
  推送命令后补一行维护备注：「git push/fetch 若需代理，以当前本机代理为准显式传
  `-c http.proxy=...`（2026-12-08 起 127.0.0.1:7890；2026-11 期间为 10090）」。
  不动任何默认值（默认仍读环境变量）。

---

## 3. 明确不做（施工红线）

| 项 | 理由（分析文档锚点） |
| --- | --- |
| Anthropic Messages 协议更换 | §3.4 六条；换掉全部下游客户端与 250 项测试契约 |
| direct 注入 attribution | §4.2：伪造客户端身份换计费归属，红线 |
| `clientInfo.name` 伪造 | §8 ① 已拍板拒；`runtime.mjs:544` 保持如实 magpie |
| `rewind/to` | 依赖 clientInfo 伪造，P3-1 |
| `session/fork` | 宿主无调用方，P3-3 |
| 常驻进程池 | P3-2；与 bridgeTtlMs / maxSessions / parkedTtlMs 三套回收语义冲突 |
| stdio MCP | §3.6；与 v0.2.6 回环加固方向相反 |
| installer 抬 3.2.1 | §0 ③；3.2.0 → 3.2.1 ACP 面无新增原语，抬版本 = 重核 5 个 sha256 |
| Windows 拒 `.cmd/.bat` | pi 口径；我们 v0.2.2/0.2.3 已支持并转义，回退是功能倒退 |
| v0.1.2–v0.2.7 已关闭问题 | 一律不重开（缓存前缀、温热重放、REPLAY_OVERFLOW、CONTEXT_WINDOW 重建、per-turn usage、compact 车道、getBridge、abort 语义、CLI_NOT_FOUND/500、classifyAcpError 状态码优先、IMAGE_BUDGET 413、cmd 元字符转义、孤儿 turn 回收、teardown 竞态） |

## 4. 提交顺序

1. `feat(acp): expose reasoning variants and honor the effort header`（W-1）
2. `feat(acp): switch effort and tools without respawning`（W-2，依赖 W-1 的 configOptions 收割）
3. `feat(acp): reload persisted sessions after a bridge recycle`（W-3，最后动 `#open()` 主链路）
4. `feat(acp): wait for the model catalog before falling back`（W-4）
5. `fix(auto): classify model denials and word pool attribution by channel`（W-5，mapError / 分类器 / 文案一个提交联动）
6. `docs: note the current local proxy port`（W-6）
7. `chore: release 0.2.8`（版本号、release notes、README 口径、publish.md 状态表、tag）

每个提交独立全绿；全部落地并 CI 9/9 后才 tag。W-4 / W-5 / W-6 相对独立，可与 W-1–W-3 并行审。

## 5. 测试与验收矩阵

- 基线 250（v0.2.7）。目标 ≥ 271（估算：W-1 +5、W-2 +5、W-3 +8、W-4 +3、W-5 +7；以实际为准）。
- 新增 fixture 能力：initialize 响应可配置广告 / 不广告 `loadSession` 与 `sessionCapabilities`；
  `session/new` 可回 `configOptions` 并可后推 `session/update`；新增 -31001 携带
  `data.reason` 的触发器。
- 兼容门（回归红线，二轮问题②后与 W-5.3 对齐）：能力位全关**且**既有 -31001 fixture 不携带
  `data.reason` 时，250 条既有测试逐条不变（v0.2.7 行为门）。W-5.1 的 `mapError` 分支为无条件
  改动（仅以 `data.reason` 出现为门，不以能力位为门），其 fixture 若需携带 reason，调整按
  W-5.3 口径单独记录在提交说明，不受本门约束。
- W-3 并发测试（二轮问题③）：双 conversationKey 并发结算后 `session-map.json` 两条条目均在盘
  且各自 digests 完整（防 read-modify-rename 丢条目）。
- 真机验证（发版前，3.2.1）：换 effort 不换 PID；桥 dispose 后 `session/load` 接回、首轮 usage
  为增量；-31001 usage_limit 按 billing 交叉核对分流。3.1.5 的 loadSession 可用性未实测，
  能力位缺失自动回落即安全。
- `npm pack --dry-run`：文件数不变（22）；`session-map.json` 是运行时产物，不入包。

## 6. 自审记录

本计划编写时逐项核对过的锚点（源码行号基于 v0.2.7 = 0177df7，施工时如前序提交变动需重定位）：

1. W-1：`core.mjs:273-289`（无 variants）、`openai.mjs:50`（只读 body）、`config.mjs:26-38/:57-76`、
   `runtime.mjs:208-211/:519-521/:541-557`；宿主 `host-223444becd7e.js:2293/:2766/:767/:769-783`；
   社区 `relay.mjs:526/:641`、`index.mjs:215/:233-237`；mistral-vibe `agent.py:673-695/:1381-1418`。
2. W-2：`runtime.mjs:236-241/:268-274/:428-446/:1082`、`turn.mjs:28`（SOFT_REPLAY_NOTE）、
   `config.mjs:150-199`；服务端 `session/close`、`set_config_option` 实测可用。
3. W-3：`agent.py:749-787`（load 回放 + 补累计 usage_update）、`runtime.mjs:306-307/:1144+`、
   `pool.mjs:30`；`SessionNotFoundError` wire 形状（-32602 + data.session_id）本轮实测。
4. W-4：社区 `relay.mjs:656-660/:751-768`；我们的 per-conv `vibe_home`（`runtime.mjs:464`）。
5. W-5：mistral-vibe 3.2.1 `acp/exceptions.py` 全量错误分类（本轮实测，W-5.1 表）；
   `turn.mjs:260-284` mapError、`auto.mjs:150-188`（ACP_PASSTHROUGH_CODES / classifyAcpError）、
   `auto.mjs:405/:428-450`（消费点）、`index.mjs:255/:535-543/:560-620`（poolStates 与 auto 接线）、
   `billing.mjs:16-18/:158-174`、`auto.mjs:11`（ACP_POOL_STATE_TTL_MS = 5 min）。
6. W-6：`git grep 10090` 全仓仅 docs/plan-v0.2.4.md:111、docs/plan-v0.2.5.md:138/:221；publish.md 零残留。

本计划相对分析文档的两处设计修正（均有源码依据）：

1. **W-3 缺口 B**：分析 §7 P1-1 写「接回前归零 reportedUsage」是错的——load 会把整段历史计入
   会话累计，归零会让首轮差分 = 全会话大小（虚报）。改为一次性通知收割器取最后一次累计 `_meta`
   作基线；收割不到则放弃 load 回落 `session/new`（v0.2.7 行为）。
2. **W-5 判据**：分析 §6.1 借鉴 pi 的 MODEL_DENIED 表时未验证 wire 形状。本轮实测确认
   mistral-vibe 的 ACP 面**没有独立的模型拒绝码**（-31001 同形双语义），判据改为
   「-31001 + data.reason:'usage_limit' + 本地 poolStates.vibeExhausted === false」三元组；
   同时顺带修正「3.2.x 池耗尽被标 RATE_LIMIT 而不回落」的既有盲区。
3. **二轮审查修订（2026-12-08 并入，四处，均为计划文本级改动，不动源码）**：
   - 问题①（W-2 设计缺口）：tools 与 effort 同请求变化时，close+new 分支会静默丢弃新 effort
     → 第 2 步补 effort 兜底 + W-2.3 回归锁；
   - 问题②（§5 与 W-5.3 自相矛盾）：「能力位全关时 250 条逐条不变」与 W-5 的无条件 mapError
     改动冲突 → 门禁收窄为「能力位全关且 -31001 fixture 无 data.reason」；
   - 问题③（W-3 并发假设错误）：一桥多会话并发写 session-map.json，read-modify-rename 会
     丢条目 → promise 链单写者队列 + §5 并发验收测试；
   - 问题④（W-5.1 表鉴权码拆行，三轮复核后修正）：二轮仲裁曾误判「该函数在 3.2.1 不存在」，
     系 rg 打到了本机 `%APPDATA%\uv\tools` 的 **3.2.0** 安装副本（该版确无此函数）却误标为
     3.2.1。3.2.1 checkout（0634fdb8）实测：`_is_forbidden_turn_error`
     （`exceptions.py:245-253`）**存在**，`from_public_error` 对 `INVALID_API_KEY` 是**两臂分叉**
     （`:303-304` 403 特例 → ConfigurationError(-31002)；`:305-306` 常态 →
     UnauthenticatedError(-32000)），「同臂映射」不成立；`INVALID_MODEL` 为独立臂
     （`:309-310`，-31002 恒定）。协议级 `UNAUTHORIZED`（`agent.py:822-827`，缺 provider key
     时提前抛 -32000，不经 `from_public_error`）与回合内分叉**两种机制并存**。表已按版本差异
     拆为 3+1 行、各自注明触发条件；排鉴权问题时 -32000 与 -31002 两条路径都查。

已知未验证项（施工前必须确认，不当作已知前提）：

1. 3.1.5 是否广告 `loadSession`、其 `UsageLimitError` 是否携带 data.reason（安全阀：能力位 / reason
   缺失一律回落 v0.2.7 行为）。
2. Bun 宿主下新路径的兼容性（沿用 v0.2.6 的 Bun 补测办法）。
3. 社区 `hasCatalog` 的分桶哈希原文（施工时核对 relay.mjs:751-758）。
4. 协议级 `UNAUTHORIZED` 路径（`agent.py:822-827`）仅在源码层确认，真机触发条件（何种
   「会话/连接器缺 key」会走到该分支）未实测——施工时可用 fixture 直接构造，不影响判据。

（计划完。状态：二轮审查修订已并入，可按 §4 顺序从 W-1 开工。）
