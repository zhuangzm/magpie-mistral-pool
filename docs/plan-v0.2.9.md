# v0.2.9 实施计划

- 状态：草案（由审方起草），W-8–W-12 已过审方复核（6 条文本修订已并入）；同日 refetch 发现两处上游前移，增补 W-13（见 §0.1）。
- 基线：`fa85444`（v0.2.8 发版 + CI 记录）。本文所有行号锚点均按该版本实测核对；施工时须按当时 HEAD 重定位。
- 定位：收尾小版本，不开新能力面。四件事：CI 计时稳定性（唯一真红过的东西）、v0.2.8 观察清单收口、直连/ACP 的**多 Agent 兼容缺口收口**（W-8/W-9，修复性质，不开能力面）、真机验证补账（需用户授权）。W-11/W-12 是新能力面，默认不进本版，留作拍板项。

## 0. 依据与拍板

v0.2.8 发布终验确认了 10 个提交、285/285、22 文件与 CI 全绿，同时留下观察清单。本轮把清单逐条做了源码级复核（锚点见各节），拍板如下：

1. **孤儿回收计时用例是本版唯一 P1。** CI run `48054287830` attempt 1 实测：9 个 job 中仅 `node 22 / macos-latest`（job `147435643953`）failure，其余 8 个全绿；attempt 2 rerun 后全绿。失败日志接口未认证返回 403，**具体红掉的用例名未取得**；但 `test/acp-orphan.test.mjs` 全是墙钟计时用例（`orphanTurnMs: 200`、固定 `delay(300)`、40ms 流节奏），余量不足是最合理的解释。按「一并治理所有计时用例」处理，不赌单点。
2. load 后 retune 撞 session-not-found、空档位数组被当「已提供」、swap/resume 路径不等待目录——三项都是实测确认的行为缺口，收进本版（P2）。
3. 真机验证（3.2.1 `session/load` 语义、`usage_update._meta` 字段齐全性、3.1.5 能力位）自 v0.2.8 起一直标「未验证」。本版立一个**用户门控**的真机验证包，把账补上（P2）。
4. 文档陈旧与观感项（无 key 档位、README 引擎口径、publish.md 钉死 250、TOML 缩进、sign-in UA 版本）收进 P3；其中 UA 版本**先探测后改**，不盲动。

### 0.1 新参考项目快照与借鉴结论（2026-12-13）

新增 3 个仓库已克隆并逐 commit 分析；既有参考项目同日 fetch 复核，多数无新动，但两处上游再次前移（增量登记为 W-13，先复核再动工）：

| 仓库 | HEAD | 与本仓关系 | 本轮结论 |
|---|---|---|---|
| `magpie-mistral-vibe-shenge`（新） | `038117a`（v0.3.6） | fork 本仓 v0.1.5 + 9 个独有提交（7 实质 + 2 chore） | W-8/W-9/W-10 吸收，W-11 留拍板，其余不采（W-12） |
| `magpie-mistral-middleware`（新） | `927fada` | hayou2002 的 Magpie 网关中间件 | 422 content-parts 修复并入 W-8 |
| `magpie-mistral-pool-2991`（新） | `436731b` | fork v0.2.8 + 移植 dhls201 进程池 | 不并入，留 v0.2.10（W-12） |
| `magpie-mistral-code`（既有） | `1836fbd` | 与 ShenGE 仓同一血统：是 `038117a` 历史中的旧点（commit 哈希逐一相同） | 无新提交；与 ShenGE 行同源，不构成第二条独立佐证 |
| `magpie-mistral-pool-dhls201` / `pi-mistral-pool`（既有） | `3e70dba` / `cb01388` | 旧参考 | 无新提交 |
| 社区 `plugins` 的 mistral-vibe（既有） | 本地 `cb286f04` = 0.1.10，**上游已到 0.1.14** | 社区官方插件 | 4 个新发布（0.1.11–0.1.14）→ W-13 |
| `mistral-vibe` CLI 上游（既有） | 本地 `0634fdb8` = 3.2.1，**上游已到 3.2.3** | 协议参照 | 3.2.2/3.2.3 的 `vibe/acp` 增量 → W-13；安装器红线不变（仍钉 3.2.0） |

拍板：W-8/W-9/W-10 定性为「多 Agent 兼容缺口收口」——修复性质、不开能力面，进本版；W-13 把两处上游前移的增量先复核（其中 0.1.13 已实测确认本仓同病，直接并入 W-6）；W-11（replay 预算随窗口缩放）属行为面变化，默认不进；W-12 各项明确不做。逐项理由见 §2 各节。

## 1. 范围

| 项 | 内容 | 优先级 | 类型 |
|---|---|---|---|
| W-1 | 孤儿回收计时用例去 flake | P1 | test |
| W-2 | resume 后 retune 撞 not-found 的同请求自愈 | P2 | fix |
| W-3 | 空档位数组不算「已提供」 | P2 | fix |
| W-4 | 目录就绪等待覆盖 swap / resume 路径 | P2 | fix |
| W-5 | 真机验证包（用户门控，消耗少量额度） | P2 | verify + docs |
| W-6 | 无 key 路径也广告 curated 档位 | P3 | feat |
| W-7 | 文案与观感收尾 | P3 | docs / chore |
| W-8 | direct 引擎 422 兼容收口（消息白名单 + content parts 规整） | P2 | fix |
| W-9 | ACP 多 Agent 兼容（custom 工具 / tool 图片 / 中段 system） | P2 | fix |
| W-10 | tool_choice 转发为指令块 | P2 | feat |
| W-11 | replay 预算随模型窗口缩放（拍板项，默认不进本版） | P3 | 拍板 |
| W-12 | 不采纳清单（进程池、fallbackContextTokens 等） | — | 记录 |
| W-13 | 上游前移增量复核（社区 0.1.11–0.1.14、vibe 3.2.2/3.2.3） | P2 | 复核 |

不做的事见 §3。

## 2. 分项设计

### W-1（P1）：孤儿回收计时用例去 flake

#### W-1.1 现状锚点（已实测）

- CI：run `48054287830` attempt 1 逐 job 结论（9 中仅 macos/node22 红）、attempt 2 全绿、日志 API 403，见 §0。
- `test/acp-orphan.test.mjs`：helper `bridge()` 默认 `sweepIntervalMs: 100`；计时用例分布——`:71`（`orphanTurnMs: 200`）、`:105`（60_000）、`:123`（`maxSessions: 1` + 200 + `sweepIntervalMs: 10_000`）、`:151`（200 + `idleMs/firstOutputMs: 5_000` + sweep 50）、`:166`（200 + `idleMs/firstOutputMs: 1_000` + sweep 50）；固定 `delay(300)` 在 `:113`（young-1）与 `:138`（pressure-1）；`waitUntil()` 与 `waitForGone(pid, 5_000)` helper 已存在（`:60` 起）。
- `src/acp/runtime.mjs`：sweeper `setInterval`（`:152-154`）；`#isOrphan`（`:1556-1572`）——已产出回合按 `orphanMs` 判、未产出回合按 `max(orphanMs, firstOutputMs + 60s)` 缓冲。产品侧判据是防御性的，本项**不动 runtime**。
- `fixtures/fake-vibe-acp.mjs`：`TRIGGER_STREAM`（`:177`）、`TRIGGER_DELAYED` 延迟 500ms（`:191`）、`TRIGGER_SLOW/IGNORE_CANCEL`（`:212-214`）、流节奏 40ms（`:184`）。

失败机理候选（按余量从小到大）：

1. `:166` late-first-token：`firstOutputMs: 1_000` 对 fixture 的 500ms 延迟只有 2× 余量，慢跑一次就吃掉。
2. `:151` live-stream：活跃流的孤儿预算只有 200ms，宿主机一次 >200ms 的调度停顿就把「正在消费」误判成孤儿。
3. `:138` pressure-1：固定 `delay(300)` 等「预取停在高水位」这一事实，慢机上 300ms 不够，老化后的钟被新拉取刷新，evictor 不驱逐 → 断言假红。
4. `waitForGone` 5s 上限对满载 macOS 上的 force-kill 收尾可能不够。

四条全是余量问题，不是逻辑错误。

#### W-1.2 设计（治理原则：把固定墙钟换成可观测条件，把余量拉到 ≥3×）

1. `:138` 与 `:113` 的 `delay(300)` → 静默期轮询：`await waitUntil(() => Date.now() - Number(conv.turn.lastProgressAt || 0) >= 250)`——等「250ms 无新进度」这个**事实**成立，而不是等一段可能不够的墙钟；young-1 语义是「不误杀」，早退无害，但统一换成轮询形式。
2. `:151` live-stream：先在 fixture 里量出 `TRIGGER_STREAM` 的实际时长 T（块数 × 40ms），把该用例的 `orphanTurnMs` 提到约 T/3（保证流确实跨过孤儿年龄且留 3× 余量）；若 T 本身不足 1s，给该用例换一条更长的流（fixture 加块数开关），而不是缩预算。
3. `:166` late-first-token：`firstOutputMs: 1_000` → `3_000`（对 500ms 延迟 6× 余量）。
4. `waitForGone` 默认 5_000 → 15_000。
5. 不改 `runtime.mjs` 的任何计时逻辑、不改默认值（`DEFAULT_ORPHAN_TURN_MS` 仍是 10 分钟，`src/acp/turn.mjs:21`）。

#### W-1.3 验收

- `node --test test/acp-orphan.test.mjs` 本机连续 20 轮全绿。
- 整版 CI 9/9 **首跑**全绿——这是对本修复的最终检验，不再接受 rerun 转绿。
- 285 基线条数不变（重写不删用例、不并用例）。

### W-2（P2）：resume 后 retune 撞 not-found 的同请求自愈

#### W-2.1 现状锚点（已实测）

- `src/acp/runtime.mjs` retune catch（`:1005-1011`）只重抛 abort，其余失败仅 debug 日志；`#isSessionNotFound`（`:934`）与 `#forgetSession`（`:856`）只服务 load 入口（`:967/:970`）。
- 时序缺口：load 成功 → 提交 conv 状态（`:985-998`）→ retune 撞 `-32602 + data.session_id` → 条目留在 session-map、conv 挂着已死的 sessionId → 下一请求按续接走向死会话 → 客户端吃一次失败请求后由 fatal 路径重建自愈。三个条件叠加才触发（回收 + 接回 + retune 瞬间会话消失），概率低，但自愈要拿用户的一次失败请求垫。

#### W-2.2 设计

把 retune 挪到状态提交之前，not-found 时同请求回落 `session/new` + 全量重放（`#open` 在 load 返回 false 时本就走这条路，实测）：

1. 成功 harvest 后先只设 `conv.sessionId = entry.sessionId`（`#setEffort` 需要它），并 `#noteConfigOptions(loaded?.configOptions)`。
2. retune；catch 里 abort 照旧重抛；`#isSessionNotFound(error)` → `#forgetSession(conv.key)` + 清掉本次已设的会话状态（`sessionId/knownDigests/fingerprint/reportedUsage` 归零口径同 `#reset`）+ `return false`。**不 `#reset`**：not-found 只说明服务端会话没了，子进程与连接完好，force-kill + 删 runner dir 是浪费。
3. 其余 retune 失败维持现状（档位漂移到下次 swap/retune，debug 日志）。
4. 施工时确认：回落路径上 `conv.loadHarvest` 已在收割后复位（不复位则手动清）；`#setEffort` 末行的 `conv.effort = effort` 在失败时不写，无需回滚。
5.（W-13 结论并入）`#isSessionNotFound` 同时识别 vibe 3.2.3 的 `-31013 SESSION_ENDED`：旧码 `-32602 + data.session_id` 与新码 `-31013` 都按「会话已消失」处理，load 与 retune 两条路径同口径自愈；旧版 CLI（3.2.0/3.2.1）不产生新码，行为不变。

#### W-2.3 验收

- fixture `--session-store` 场景 + 新开关 `--retune-not-found`（load 成功后 `set_config_option` 回 `-32602 + data.session_id`；参数化再跑一遍 `-31013` 形态）：断言同请求 200、走新会话（`sess=1`）、`replay=1`、session-map 条目已删、子进程 PID 不变。
- 非 not-found 的 retune 失败仍「不丢弃已恢复会话」（现状测试保持不变）。

### W-3（P2）：空档位数组不算「已提供」

#### W-3.1 现状锚点（已实测）

`#thinkingOptionOffered`（`runtime.mjs:731-734`）判据是 `option?.id === 'thinking' && Array.isArray(option.options)`——**不看长度**，`options: []` 也算「已提供」。调用点：`:309`（canMutate）、`:744/:750`（目录等待收口）、`:811`（swap 守卫）、`:1005`（resume retune）。后果：空档位子进程既不等待目录，又会尝试就地改档（吃 -32602，swap 路径直接 `#reset` 杀温子进程）。

#### W-3.2 设计

拆成两个判定：

- `#thinkingOptionOffered(conv)`：thinking 选项存在且 options 数组非空——供 canMutate / swap 守卫 / retune 使用。
- `#thinkingOptionDefinitive(conv)`：thinking 选项存在（数组即可，含空）——供 `#waitForCatalogOptions` 提前收口：空档位是子进程的**确定性回答**，不该为它等 15s。

效果：空档位子进程不再尝试就地改档，effort 变化沿 v0.2.7 的 rebuild 路径落地（respawn + TOML，行为正确）；也不为它白等目录。对「非空档位」「无 thinking 选项」两类已观测形态逐字节不变。

未验证：真实 3.2.x 是否会出现 thinking + 空 options 形态（fixture 从未造过）。按防御性收口，不影响任何已观测形态。

#### W-3.3 验收

- fixture 新形态（session/new 回 thinking 选项 + 空 options）：(a) effort 变化走 rebuild，断言 spawn 计数 +1；(b) session/new 后不进入目录等待（断言无 15s 停顿）。
- 既有 285 条不变。

### W-4（P2）：目录就绪等待覆盖 swap / resume 路径

#### W-4.1 现状锚点（已实测）

- `#waitForCatalogOptions`（`runtime.mjs:743-756`）只在 `#open` 的 session/new 分支（`:687`）调用；`#swapTools` 的 session/new（`:795-815`）与 `#loadPersistedSession` 成功路径（`:985-1015`）都不调用。
- `vibeHome` 是 `#open` 局部变量（`:542`），conv 上只存了 `workDir`（`:546`，`#reset` 清于 `:1509`）。
- 后果：目录未落地时 (a) swap 后 `#thinkingOptionOffered` 为 false → spawnEffort 守卫跳过 retune，新会话静默保持 spawn 档位（下次 effort 变化才自愈）；(b) resume 后 configOptions 缺 thinking → retune 同样跳过。
- `#catalogWaitMs`（`:757-760`）：`0` = 不等，负数/非法回落 `DEFAULT_CATALOG_WAIT_MS = 15_000`（`turn.mjs:29`）。

#### W-4.2 设计

1. `#open` 存 `conv.vibeHome = vibeHome`（`:546` 旁），`#reset` 清（`:1509` 旁）。
2. `#swapTools`：`#noteConfigOptions(created.configOptions)` 之后、spawnEffort 守卫之前 `await this.#waitForCatalogOptions(conv, conv.vibeHome, signal)`。
3. `#loadPersistedSession` 成功路径：`#noteConfigOptions(loaded?.configOptions)` 之后、retune 之前同样等待（注意与 W-2 的顺序：等待在前，retune 在提交前）。
4. 等待受现有 `catalogWaitMs` 门控（0 可关），并依赖 W-3 的 definitive 判定避免对空档位子进程白等——**W-4 必须排在 W-3 之后**。
5. 代价说明：swap 发生在温子进程上（目录早已落地）通常零等待；resume 发生在回收后的新子进程上，可能等最多 15s，与 `#open` 新会话路径同口径，属已知且可配置的取舍。

#### W-4.3 验收

- `--catalog-late` 场景下换工具集：断言 retune 生效（请求档位落地，`sess=2:replay=1`）。
- `--catalog-late` 场景下 load 接回：断言 retune 生效（请求档位落地，`sess=0:replay=0`）。
- `catalogWaitMs: 0` 时两路径均不等、行为与现状一致。

### W-5（P2）：真机验证包（用户门控）

只在用户明确说「跑真机」并接受消耗少量额度后执行；建议临时把 `bridgeTtlMs` 配短以缩短回收等待。逐项记录到 `docs/real-machine-2026-12.md`，实测与未能触发分开写：

1. **`usage_update._meta` 字段齐全性**（promptTokens/completionTokens/cachedTokens/steps）。若真机缺 `steps`，load 的 usable 判定恒 false → session/load 功能等于静默关闭（安全方向，但 v0.2.8 的 W-3 等于白做）。验证方式：debug 日志看 `resumed persisted Vibe session ... via session/load` 是否出现。
2. **`session/load` 的 thinking 恢复语义**（恢复落盘档位还是 spawn 期缺省）。c46cef1 的幂等 retune 两种语义下都正确，此验证只为记录事实。
3. **3.1.5 能力位**：是否广告 `loadSession`、其 -31001 是否带 `data.reason`（安全阀验证）。
4. **换 effort 不换 PID**：`session/set_config_option` 后子进程存活、spawn 计数不增。
5. **桥回收后接回**：两轮对话 + 回收 + 第三轮，确认走 load 而非重放。
6. **（机会性）-31001 + `data.reason` 分流**：无法主动触发，额度耗尽或单模型拒付出现时记录 402/403 归类是否符合 v0.2.8 W-5 设计。

### W-6（P3）：无 key 路径也广告 curated 档位

现状锚点（已实测）：根 `index.mjs` `provider.models` 的无 key 早退（`:689-695`）直接返回 `markFallback(cloneStaticModels(...))`，不套 `withVariants`（`:389-392` 只作用于 loadModels 分支）——未登录时即使 THINKING 表有档位也不广告，与「无桥时与 THINKING 表一致」的验收口径有出入（方向保守）。

设计：无 key 的 `cloneStaticModels` 分支同样套 `withVariants(models)`（内部本就回落 `staticThinkingLevels`）；`provider?.models` 形状分支不动（宿主静态定义，无档位信息可依）。只加不发，绝不编造。同时吸收社区 0.1.13（经 W-13 核实本仓同病）：`variantsOf`（`:382-387`）改为按档位原生顺序原位映射——`off` → `none` 不再挪到末尾，与社区 `ec534272` 的修法逐字对齐。

验收：无 key 时 THINKING 表有条目的模型带 `variants`（形状同 v0.2.8 W-1），无条目的模型不带；含 `off` 的档位序列保持原生键序（`off` 原位为 `none`）。

### W-7（P3）：文案与观感收尾

1. README 双语 acp 引擎小节补一句：`-31001 + data.reason=usage_limit` 映射 402 与能力位、**引擎门控无关**，纯 `engine: 'acp'` 客户端同样从 429 变 402（实测 `mapError`，`src/acp/turn.mjs:282-300`，无任何门控）。v0.2.8 发布说明只在 auto 语境叙述过，这里补齐。
2. `docs/publish.md` 发版前检查清单（`:132`）钉死的 `250/250` → 「全量测试通过（当前 285 条，勿在清单里钉死数字）」，防止每次发版都陈旧。
3. `src/acp/config.mjs:219` 的 `thinking_levels` TOML 行多两格缩进，对齐同级（观感，TOML 输出不受影响）。
4. sign-in UA：`DEFAULT_SIGN_IN_UA`（`src/signin.mjs:22`）写 `3.1.5`，安装器钉 `VIBE_VERSION = '3.2.0'`（`src/acp/install.mjs:13`）。**先探测** vibe 3.2.0 自带 mistral-client-python 的真实控制面 UA 版本串，再决定是否对齐；探测不到就不改（控制面 UA 从未被判异常，现状无故障，风险大于收益）。
5. 记录不改两项：`tools` 重排序会触发一次 swap（`JSON.stringify` 比较，与 v0.2.7 指纹语义一致，客户端基本不重排序）；`#swapTools` 失败一律 `#reset`（保守面，已有回归锁）。

### W-8（P2）：direct 引擎 422 兼容收口

#### W-8.1 现状锚点（fa85444 实测）

- `src/thinking.mjs`：`THINKING_FIELDS` `:9`；`asMistralMessage` `:33-48` 只搬 thinking 字段，**未知消息字段与 `developer` role 原样透传**；`transformString` `:50-64` 的快速路径是 `body.includes('reasoning')`；`mistralBody` `:72-85`。
- 根 `index.mjs:105`：`createPluginFetch` 内 `mistralBody(body)` 是 direct 引擎的唯一规整入口；ACP 路径自行宽松解析，不受影响。
- 两个现场故障源（ShenGE v0.3.6 `038117a` 与 hayou2002 中间件各自实测）：
  1. 消息级未知字段（WorkBuddy 的 `startsNewUserRequest`、`cache_control`、`annotations` 等）→ Mistral 422 `extra_forbidden`；
  2. 回放的 assistant content parts 形如 `{"annotations":[],"text":"..."}`（无 `type`）、`output_text`、带 `logprobs` → 422 `string_type`；
  3. `developer` role 与 `max_completion_tokens` 直连不接受。

#### W-8.2 设计

1. `MISTRAL_MESSAGE_FIELDS = new Set(['role', 'content', 'name', 'prefix', 'tool_calls', 'tool_call_id'])`（`THINKING_FIELDS` 在处理前豁免）；`asMistralMessage` 先删未知字段、`developer` → `system`，再走既有 thinking 搬运；返回值语义改为「消息是否有任何调整」。
2. `transformString`：快速路径 `includes('reasoning')` 删除——白名单需要逐消息检键，无法靠触发词短路；代价是每个 direct 请求体一次 `JSON.parse`（体已物化、线性成本，相对 API 往返可忽略；未改写时原样返回原值，byte-identity 保持）。
3. `max_completion_tokens` → `max_tokens`（仅当 `max_tokens` 未定义），并删除原键。
4. content parts 规整（借 hayou2002 口径，只碰需要碰的）：对 `part.text` 为字符串的块，当 `type` ∈ {undefined, `'text'`, `'output_text'`, `'input_text'`} 且不带 media keys（`image_url`/`input_audio`/`file`/`video_url`/`thinking`）时重写为 `{ type: 'text', text }`（顺带清掉 part 级 `annotations`/`logprobs`）；消息级 `annotations` 删除；其余块（media、thinking、未知 type）一律不动。
5. 不做的：不发明 Mistral 不接受的块类型、不碰 string content、不改 ACP 路径；覆盖边界为**消息级**——请求级未知字段（`store`/`user`/`service_tier` 等）不在本项范围，现场若仍 422 按新故障单独定位。

#### W-8.3 验收

- `test/thinking.test.mjs` 新增 ≥5 条：无 `type` 文本块规整、`output_text` 规整、带 `annotations`/`logprobs` 的消息、WorkBuddy 私有字段被删、`max_completion_tokens` 改写、`developer` → `system`、**合规 body 零改写**（返回原引用、字节不变）。
- 既有 285 条不变（既有用例只用白名单内的合法字段）。

### W-9（P2）：ACP 多 Agent 兼容（custom 工具 / tool 图片 / 中段 system）

#### W-9.1 现状锚点（fa85444 实测）

- `src/acp/openai.mjs`：`normalizeTools` `:56-70`（只认 `type === 'function'` 或裸对象，`parameters` 只读 `fn.parameters`）；`promptImages` `:115-121` 与 `toPromptBlocks`（`:313` 起）的图片分支只看 `role === 'user'`；`splitSystem` `:123-135` **全量提取**任意位置的 system/developer。
- `src/acp/runtime.mjs`：`#planPrompt` 增量过滤 `:516-517` 只认 `user/developer`；`#deliverToolResults` `:1141-1161` 只回文本（`clampToolText(textOf(...))`，文本-only resolve 在 `:1154-1157`）。
- 后果：`type: 'custom'` 工具（部分 Agent 网关）被静默丢弃；tool 消息里的截图/图片既不进 prompt 也不回传给工具调用方；中段 system 被拆进 `split.system`，客户端回放的历史与 Vibe 侧对话记录错位。

#### W-9.2 设计（对齐 ShenGE `038117a` 与 `24e30c9`，已逐行核对）

1. `normalizeTools`：`type === 'custom'` 时取 `tool.custom`（`038117a`）；`parameters ?? fn.input_schema ?? fn.inputSchema` 的回落来自 `24e30c9`。
2. `promptImages` / `toPromptBlocks` 图片分支纳入 `role === 'tool'`；`#deliverToolResults` 在文本块后追加 `imageParts(message.content)`（`content: [{ type: 'text', text }, ...images]`），沿用既有 `imageParts` 提取与图片预算口径。
3. `splitSystem` 改为**只提取开头连续**的 system/developer 块（前缀 while 扫描），中段 system 留在 `messages` 里由 `renderMessage` 的 `<system_update>` 渲染；`#planPrompt` 增量过滤同步纳入 `role === 'system'`（否则中段 system 在增量请求里被丢）。
4. 升级代价（必须写进发布说明）：中段 system 客户端的 `#conversationKey`（`runtime.mjs:407-413`，hash `split.system + firstUser`）、fingerprint（`:271-274`，`{system, model}`）与 `knownDigests`（`:384-385`）口径都会变 → 升级后首个请求一次软重建（不丢单）；开头连续 system 的客户端（主流形态）逐字节不变。

5.（W-13 结论并入）parked 快路径（`runtime.mjs:276-281`）加 `toolsChanged` 守卫：携带结果但工具列表变更的续接**不走原地交付**（现状会把结果交给旧工具集的温会话），跳过快路径后由既有 `#reset` → 全新 `#open`（新工具集）→ 全量重放接手，结果以 `<tool_result>` 进 replay、图片经本项 `promptImages` 随行——与社区 0.1.11「取消等待 turn + 新会话 + 重放」同语义。补回归：「parked + 变更工具列表 → 子进程换新、replay=1、结果与图片都进重放」。

#### W-9.3 验收

- `test/acp.test.mjs` 新增 ≥3 条：`type: 'custom'` 工具进 catalog；tool 消息图片出现在回传 content 与 prompt blocks；中段 system 保留在 replay 文本（`<system_update>`）、开头连续提取行为与现状一致。
- 既有 285 条不变（既有 `splitSystem` 用例都是开头连续形态）。

### W-10（P2）：转发 tool_choice 为指令块

#### W-10.1 现状锚点（fa85444 实测）

- `parseChatBody`（`openai.mjs:42-54`）不读 `tool_choice`，静默丢弃；`buildReplayText` 调用点 `runtime.mjs:361-362`、`toPromptBlocks` 调用点 `:375-381`；`programmaticNames`（`openai.mjs:188`）已存在可复用。

#### W-10.2 设计（对齐 ShenGE `24e30c9`）

1. `normalizeToolChoice(value)`：`'none'`/`'required'`（trim + lowercase）→ `{ mode }`；`{ function: { name } }` 或 `{ name }` → `{ mode: 'tool', name }`；其余 undefined。
2. `formatToolChoice(toolChoice, { tools, serverName })` 生成 `<magpie_tool_choice>` 指令块：none → 本轮不调任何工具；required → 必须至少调一个客户端工具（`tools.length === 0` 时返回空，不产生自相矛盾的指令）；tool → 必须调指定工具（经 `programmaticNames` 映射）。
3. `buildReplayText` / `toPromptBlocks` 接受 `toolChoice, tools, serverName`，指令块追加在末尾（`toPromptBlocks` 计入 `maxBytes` 预算，超限按既有 413 口径）；runtime 两个调用点透传 `request.toolChoice`。
4. 诚实口径（README 双语）：这是 prompt 级指令，不是协议强制——模型可能不遵守；不据此改 4xx 语义、不引入重试。
5. 不采用 ShenGE 同提交对 `<magpie_context>` 引导文案的大改写（`tool_denied` 语义解释属其 fork 独立口径，本仓无现场问题）。

#### W-10.3 验收

- 新增 ≥3 条：`normalizeToolChoice` 三形态 + 非法值；replay 文本含指令块（none/required/tool 三态）；增量路径 `toPromptBlocks` 追加块且预算溢出走 413。

### W-11（P3，拍板项，默认不进本版）：replay 预算随模型窗口缩放

ShenGE `79db948` 的 `replayBudgetOf(maxContextLength, explicit)`：显式配置封顶 12 MiB，否则 `min(8 MiB, max(1 MiB, context × 4))`。对 1M 窗口模型（公布 927K）收益真实——当前固定 4 MiB 在长会话 + 压缩点附近贴线。但这是行为面变化（413 触发点移动），与本版「收尾小版本」定位冲突，默认不进；留 v0.2.10 连同进程池一起拍板，此处仅登记。

### W-12：明确不做清单

1. **进程池**（`magpie-mistral-pool-2991` `436731b`，移植 dhls201 `3e70dba` 的 `AcpProcessPool`，349 行 + runtime 集成 155 行）：per-key 固定常驻 worker、`processPoolSize`、warmup、失败 2s 冷却重启。不并入：v0.2.8 刚把 `session/load` 落稳，池改变「会话 → 子进程」映射，与 load 的接回语义交叠，需要一起设计而非叠加；2991 版已适配 v0.2.8 teardown，可作 v0.2.10 的起点。
2. **`Turn.fallbackContextTokens`**（ShenGE `5339fef`，串行 parked 调用的 usage 兜底）：本仓 v0.2.8 的 `mergeUsage` 字段级取大已覆盖同场景（不二次相减、不滞后）。
3. **live context 上报缩放**（ShenGE `7b12828`）：与 Magpie 宿主用量卡口径的交互未验证，且本仓 usage 口径刚在 v0.2.8 W-5 定稿，不动。
4. **prompt 引导文案大改写**（ShenGE `12acc7d` 及 `24e30c9` 的 context 段重写）：低收益，W-10 只取指令块。
5. **fork 的上游自动同步 workflow**（ShenGE `1836fbd`）：fork 维护设施，本仓是上游，不适用。

### W-13（P2）：上游前移增量复核（社区 0.1.11–0.1.14、vibe 3.2.2/3.2.3）

扩写当日 refetch 发现两处上游前移，施工前先逐项复核，产出「无影响」结论或对下述各 W 的小修：

1. **社区 0.1.13（原生档位顺序，已核实本仓同病）**：`variantsOf`（根 `index.mjs:382-387`）现状把 `off` 过滤后在末尾补 `none`——与社区修复前的写法逐字同构。并入 W-6：改为 `levels` 原生顺序原位映射（`off` → `none`），补顺序断言。
2. **社区 0.1.11（带变更工具列表的续接）**：社区在续接请求携带变更工具列表时取消等待中的 turn、开新会话并重放，tool_result 图片随行。启示：W-9 的 tool 图片回传对应真实场景（Magpie 网关的 Codex 工具搜索会改工具列表）；并对照本仓 `#swapTools` 是否覆盖「parked 会话 + 工具列表变更」组合，不覆盖则 W-9 施工时补。
3. **社区 0.1.12（列出模型时读账号目录）**：对照本仓 W-4/W-6 的等待+回落口径，确认是否需要跟进（预期不跟进：本仓不主动拉取，只等待/回落）。
4. **社区 0.1.14（迟到的第二个调用）**：程序在前一工具运行中又起调用时，社区让 turn 对客户端未见过的调用继续等待结果。对照本仓 parked/`#deliverToolResults` 语义，确认不适用或补防御。
5. **vibe 3.2.2/3.2.3**：`vibe/acp` 大改（agent.py +314、exceptions.py +114、auth.py +146、session.py +82）；changelog 明示「mid-turn HTTP 401 改为显示 sign-in 过期/被拒信息而非 Invalid API key」——可能影响 401 文案判据（W-2 相关 mapError 口径）；另有 `_retired_medium_3_5.py`（Medium 3.5 退役面）需核对本仓静态模型表与 README。复核后按需微调；W-5 真机项注明当时安装的 CLI 版本；安装器红线不变（仍钉 3.2.0）。

**复核结论（2026-12-13，施工首轮，逐项实测）**：

1. **0.1.13**：确认（见上），并入 W-6，随 W-6 提交落地。
2. **0.1.11**：**未被覆盖，需在 W-9 补**——本仓 parked 快路径（`runtime.mjs:276-281`）只比对 fingerprint（system+model），不比对工具列表；带结果 + 变更工具列表的续接会把结果交给**旧工具集**的温会话续跑。修法（已并入 W-9.2）：快路径加 `toolsChanged` 守卫——变更时跳过交付、`#reset` 后走全新 `#open`（新工具集）+ 全量重放（结果以 `<tool_result>` 进 replay，图片经 W-9 的 `promptImages` 随行），与社区 0.1.11 的「取消等待 turn + 新会话 + 重放」语义一致。
3. **0.1.12**：**不跟进**。本仓模型面是目录驱动（session initialize 的 configOptions + 目录缓存文件）+ 静态回落，刻意不做「列出时主动拉取」；W-4 的等待收口已覆盖会话路径。
4. **0.1.14**：**不适用**。本仓 parked 模型把同一 turn 的所有调用都交给了客户端（`finish_reason: tool_calls` 携带全部 pendingCalls），且 `#deliverToolResults` 要求**全部** pending id 齐才续跑——不存在「客户端没见过的调用」，社区修的是其缓冲 writer 特有的形态。
5. **vibe 3.2.2/3.2.3**：三个新码需要动作、三个明确不动：
   - `-31012 MODEL_REQUIRES_UPGRADE`（`data.reason = model_requires_upgrade`，可选 `data.model`；上游注释明示「不用 -31001，免得被当成 usage limit」）：本仓 `mapError` 未识别 → 落 `PROVIDER_ERROR/500`。**修**：`mapError` 映射 `-31012` → `MODEL_REQUIRES_UPGRADE/403`（带 data）；`classifyAcpError` 对该码直接返回 `'model_denied'`（上游已自行消歧，无需 -31001 那套计费快照门），复用 v0.2.8 的 403 应答与按模型 30 分钟标记。独立提交，插在 W-2 之后。
   - `-31013 SESSION_ENDED`（"This session has ended."）：本仓 `#isSessionNotFound` 只认 `-32602 + data.session_id`。**修（并入 W-2）**：`-31013` 一并视为「会话已消失」，load 与 retune 两条路径都走同请求自愈。
   - `-31010 TURN_ALREADY_RUNNING` / `-31011 SESSION_OPEN_ELSEWHERE` / `-31014 VIBE_HOME_ACCESS_DENIED`：**不动**。前两者需要「同一 Vibe home 被另一窗口占用」，本仓每会话独立临时 home，机制上不可达；`-31014` 文案不含 hint 词，按 `'other'` 原样 500 透传（信息已足够排障），不回落不冷却。
   - mid-turn 401 文案变化是 **Rust CLI 的显示层**（changelog 原文只涉 `Invalid API key` 的展示）；ACP wire 上 3.2.3 的 `UnauthenticatedError`（-32000）与消息形态未变，`AUTH_HINTS` 判据不受影响。**不动**。
   - `_retired_medium_3_5.py`：**真实文件**（`vibe/core/config/_retired_medium_3_5.py`，`vibe_schema.py` 从它 import `medium_3_5_notice`；此前审方勘误有误，已核实）。其内容证实 Mistral 对 Free/Pro 的 Vibe key 拒绝 medium 系列（含 `mistral-medium-latest`）——正是 v0.2.8 model_denied 处理的现实来源，3.2.3 的 `-31012` 把它正式化，上面的映射即收口。本仓目录驱动的模型面与别名（`mistral-medium-3.5` → `mistral-medium-latest`，`core.mjs:309-310`）无需改动。**不动**。

## 3. 红线

- 不重开 v0.1.2–v0.2.8 已闭合的任何修复（abort 语义、tar 相对路径、teardown、计费口径、429/402/403 分类…）。
- 不伪造 clientInfo / 聊天 UA（红线不变）；W-7 的 UA 项仅限控制面版本串对齐，且先探测后动。
- 不升安装器（留 3.2.0）、不动 attribution、不做 resident 池、不用 rewind/to、不用 stdio MCP。
- 不新增配置项：W-4 复用现有 `catalogWaitMs`；W-2/W-3 无配置。
- W-8 只做形状规整不改语义：media/thinking 块与未知块类型不碰、未改写的 body 原值返回；W-9 的 splitSystem 改动接受「中段 system 客户端升级后一次软重建」，不做双轨兼容；W-10 是 prompt 级指令，不伪造协议强制语义。
- 不并进程池、不做 replay 预算缩放（W-11/W-12，留 v0.2.10 拍板）。
- W-5 真机验证只在用户明确授权后执行；commit / push / tag / Release 仍只在用户要求时做。
- 行为口径若变（本版预期无），发布说明继续双语明示。

## 4. 提交顺序

1. `docs: recheck the moved upstreams before the compat work`（W-13，0.1.13 顺序修随 W-6 提交落地）
2. `fix(test): derattle the orphan reclamation timing cases`（W-1）
3. `fix(acp): fall back to a fresh session when the resumed one vanished mid-retune`（W-2）
4. `fix(acp): stop treating an empty thinking level list as offered`（W-3）
5. `fix(acp): map vibe 3.2.3's model-upgrade denial to the model-denied answer`（W-13 结论：`-31012` → 403/`model_denied`）
6. `fix(acp): wait for the model catalog on the swap and resume paths`（W-4，依赖 W-3 的 definitive 判定）
7. `fix(direct): normalize replayed message shapes Mistral rejects`（W-8）
8. `fix(acp): accept custom tools, tool images and mid-history system messages`（W-9，含 parked+工具变更守卫）
9. `feat(acp): forward tool_choice as an instruction block`（W-10）
10. `feat: advertise curated effort variants in their native order without a key`（W-6，含 0.1.13 顺序修）
11. `docs: refresh stale checklists and engine error wording`（W-7）
12. （用户授权后）`docs: record the real-machine verification round`（W-5）
13. `chore: release 0.2.9`

每提交独立全绿。CI 9/9 **首跑**全绿是对 W-1 的最终检验（不再靠 rerun 转绿）；tag 仍只打在用户要求之后。

## 5. 测试与验收矩阵

- 基线 285（v0.2.8 含发版前三条回归）；目标约 309（304–313）：W-1 重写既有计时用例（条数不减）、W-2 +3（含 `-31013` 参数化）、W-3 +2、W-4 +3、`-31012` 映射 +2、W-6 +1–2（含 0.1.13 顺序断言）、W-8 +5–7、W-9 +4（含 parked+工具变更回归）、W-10 +3；W-13 复核产出已并入对应 W 的计数。
- 兼容门：除 W-1 自身的计时重写外，285 条逐条语义不变；`npm pack --dry-run` 仍 22 文件；`session-map.json` 仍不入包。
- W-8 的白名单对既有用例只用合法字段，逐条核对后同样不变；W-9 既有 `splitSystem` 用例均为开头连续形态，不受影响。
- W-1 额外验收：orphan 文件本机连续 20 轮全绿 + 整版 CI 首跑 9/9。
- fixture 新开关/形态：`--retune-not-found`（W-2）、thinking + 空 options 形态（W-3）、`--catalog-late` 复用（W-4）；W-8/W-9/W-10 的消息、工具与 tool_choice 形态在 thinking/acp 既有测试文件内构造，不加 fixture 开关。
- 真机项（W-5）不进测试矩阵，单独成文档。

## 6. 自审

### 已实测锚点（fa85444）

- CI run `48054287830` attempt 1 逐 job：仅 `node 22 / macos-latest`（job `147435643953`）failure；attempt 2 全绿；日志 API 未认证 403。
- `test/acp-orphan.test.mjs`：计时用例 `:71/:105/:123/:151/:166`、固定 `delay(300)` `:113/:138`、`waitUntil`/`waitForGone(5s)` helper。
- `src/acp/runtime.mjs`：sweeper `:152-154`；`#isOrphan` `:1556-1572`；`#thinkingOptionOffered` `:731-734`；`#waitForCatalogOptions` `:743-756`（仅 `:687` 调用）；`#catalogWaitMs` `:757-760`；swap 守卫 `:811`；load 提交与 retune catch `:985-1011`；`#isSessionNotFound` `:934` / `#forgetSession` `:856`（现仅 `:967/:970`）；vibeHome 局部 `:542`、conv.workDir `:546/:1509`。
- `fixtures/fake-vibe-acp.mjs`：`TRIGGER_STREAM` `:177`、`TRIGGER_DELAYED` 500ms `:191`、`TRIGGER_SLOW/IGNORE_CANCEL` `:212-214`、40ms 节奏 `:184`。
- 根 `index.mjs`：无 key 早退 `:689-695`、`variantsOf/withVariants` `:382-392`。`src/acp/turn.mjs`：`mapError` `:282-300`、`DEFAULT_ORPHAN_TURN_MS` `:21`、`DEFAULT_CATALOG_WAIT_MS` `:29`。
- `docs/publish.md:132` 钉死 250/250；`src/signin.mjs:22` UA 3.1.5；`src/acp/install.mjs:13` 3.2.0；`src/acp/config.mjs:219` 缩进。
- 新参考锚点（W-8–W-10，fa85444 实测）：`src/thinking.mjs` `:9` / `:33-48` / `:50-64` / `:72-85`；根 `index.mjs:105`（direct 唯一入口）；`src/acp/openai.mjs` `parseChatBody` `:42-54`、`normalizeTools` `:56-70`、`promptImages` `:115-121`、`splitSystem` `:123-135`、`programmaticNames` `:188`、`buildReplayText` `:237`、`toPromptBlocks` `:313`；`src/acp/runtime.mjs` split 消费 `:255-256`、fingerprint `:271-274`、`knownDigests` `:384-385`、`#conversationKey` `:407-413`、replay 调用点 `:361-362`、blocks 调用点 `:375-381`、`#planPrompt` `:506-524`、`#deliverToolResults` `:1141-1161`。
- 参考实现已逐行核对：ShenGE `038117a`（thinking 白名单、openai 三处、runtime 两处）、`24e30c9`（tool_choice 全套，含 `parameters` 回落归属）、hayou2002 `mistral-content.middleware.js`（57 行全文）；2991 `436731b` 进程池（`src/acp/process-pool.mjs` 349 行）已读并判定不并入（W-12）。
- 上游前移实测（扩写当日 refetch）：社区 mistral-vibe 上游已到 `0.1.14`（4 个发布 `de208a03`/`ca866788`/`ec534272`/`73e0855b`）；vibe CLI 上游已到 `3.2.3`（`56f94359`/`35af0100`）；本仓 `variantsOf`（`index.mjs:382-387`）与社区 0.1.13 修复前逐字同构（`off` 挪尾）。

### 未验证（如实保留，施工与验证时处理）

- macOS 那次失败的具体用例名（日志 403）；W-1 的归因是余量治理，不是单点确诊——若施工中能拿到认证日志，先补确诊再动手。
- 真实 3.2.x 是否存在 thinking + 空 options 形态（W-3 按防御性处理）。
- vibe 3.2.0 对应客户端的真实控制面 UA 版本串（W-7 先探测）。
- W-5 全部真机项（`_meta` 字段、load 恢复语义、3.1.5 能力位、PID 不变、接回、402/403 分流）。
- 回落路径上 `conv.loadHarvest` 是否已在收割后复位（W-2 施工时确认）。
- W-8/W-9 的现场故障形态来自 ShenGE 与 hayou2002 的现场样本与 commit 描述，本仓无直接 422 现场；施工后借 W-5 真机包补一次 direct + ACP 冒烟。
- W-9 升级代价（中段 system 客户端一次软重建）的用户面大小未知，发布说明按「可能发生」明示。
- W-10 指令块对 Vibe 模型的实际遵循率未验证（与 ShenGE 同口径：尽力转发，不承诺强制）。
- W-8 覆盖边界为消息级：请求级未知字段（`store`/`user`/`service_tier` 等）未规整，现场若再遇 422 需单独定位。
- W-13 各项未复核（0.1.11 的 parked+工具变更组合、0.1.14 迟到调用、3.2.2/3.2.3 的 401 文案与 Medium 3.5 退役面）；上游在扩写当日仍在移动，开工前再 fetch 一次。

### 设计取舍记录

- W-2 回落不 `#reset`：not-found 只说明服务端会话没了，子进程与连接完好；`#reset` 会 force-kill + 删 runner dir，纯浪费且丢温启。
- W-1 用「静默期轮询」替代固定 `delay(300)`：等预取停在高水位这个事实成立，而不是等一段可能不够的墙钟；CI 首跑全绿是唯一可信的收口证据。
- W-4 接受 resume 路径最多 15s 等待：与 `#open` 新会话同口径，`catalogWaitMs: 0` 可关；这是 v0.2.8 计划已接受取舍的补全，不是新债。
- W-8 撤掉 `includes('reasoning')` 快速路径：白名单必须逐消息检键，无法触发词短路；每个 direct 请求体多一次 `JSON.parse`（体已物化、线性成本），未改写时原值返回保持 byte-identity。
- W-9 把本仓现状的「全量提取 system」改为 ShenGE 口径的「开头连续提取」：中段 system 留在消息流里，历史前缀与 Vibe 侧记录才能对齐；接受升级一次性软重建，不做双轨。
- W-10 只取指令块，不采用 ShenGE 对 `<magpie_context>` 引导文案的大改写：本仓无 `tool_denied` 现场问题，文案变更收益低、审校成本高。
