# v0.2.10 实施计划

- 状态：v4（2026-12-17 修订）——两项拍板已定：**§0 第 7 条 → 方案 B（请求路径永不自装）**；**§0.2 → 方案 A（0.2.10 = W-6 + W-7 + W-2 + 文档，W-1 顺延 0.2.11）**。v3 的两条 P1（F3/F4）保留；本轮并入四条收口（N-A 签名基准、N-B 默认模型兜底、N-C/N-D 池验收、N-E/N-F 返回形状与门控）与三条勘误（R1 签名与桥解耦、R2 `:1207` 不改、R3 回落门槛）。待复核后施工。
- 基线：`20ee74d`（v0.2.9 发版 + 真机验证记录 + CI 记录；tag `v0.2.9` → `59ea526`，Release `480131493`，CI run `49073690317`/`49073931676` 均 attempt 1 success、9 job 全绿）。`20ee74d` 只加了一份文档，代码与 `a7c40fc` 逐行一致；**全文行号一律按 `20ee74d` 口径书写**，施工时仍按当时 HEAD 重定位。
- 定位：修复 + 能力两段。修复段（0.2.10 主体）：**CLI 版本下限**（W-6，旧 `vibe-acp` 会让目录里的模型全部 `Unknown model`）与 **模型列表以运行中的子进程为准**（W-7）。能力段：**replay 预算随窗口缩放**（W-2，随 0.2.10 一起发）与 **opt-in 进程池**（W-1，**顺延 0.2.11**）。真机项继续挂用户授权门控。「请求路径不下载 / 池默认关闭 / 已知档位逐字节不变」是本版的兼容底线。
- v4 修订摘要：① **F5 拍板为方案 B**：请求路径永不自装，`ensureVibeAcp` 不引入（连骨架都不留），`autoInstallCli` 只作 0.2.11 候选记入 W-5 第 9 条；② **发版切分拍板为方案 A**：W-1 整体顺延，§0 第 2 条降为「设计约束（验收另列）」，N-C 三条补进 W-1.3，N-D 改「语义等价」；③ **R1**：W-7 签名按 key 存放、**与桥生命周期解耦**，采集时定格，禁止读临时 `vibeHome`；④ **R2**：默认模型兜底只在 `runtime.mjs:240` 读 `#preferredModel()`，`:1207` 不改；⑤ **R3**：收窄增「当前列表未带 `magpie.fellBack`」门槛，防止两侧同时回落时误收窄；⑥ **N-E**：`pickVibeAcp` 返回 `{ binary, version, meetsFloor }`；**N-F**：门控原样复用 `index.mjs:250` 三条件；⑦ 计数重算：W-6 7–9 / W-7 14–18 / W-2 8 → **344–350**。

## 0. 依据与拍板

v0.2.9 收尾时约定的 v0.2.10 范围：①进程池（2991 fork 起点）；②W-11 replay 预算缩放；③`-31012` 线上 `data.model` 观测；④W-5 真机验证包继续门控。本轮侦察取证后的拍板：

1. **replay 缩放对已知档位是零变化**（重要，v0.2.9 计划 W-11 的「收益真实」判断须修正）：ShenGE `79db948` 公式 `min(8 MiB, max(1 MiB, ctx×4))` 的地板是 1 MiB——那是**它的旧默认值**（其 `MAX_REPLAY_BYTES = 1 MiB`），故 1M 窗口 → 4 MiB 对它是 4× 提升（其自测 `replayBudgetOf(1_048_576) === 4 MiB` 证实）。本仓默认已是 4 MiB（`src/acp/openai.mjs:12`），按本仓地板套用后：262_144 → 4 MiB（不变）、1_048_576 → 4 MiB（不变）。**本项的真实收益是前瞻性的**：未来 context > 1 MiB 的窗口按同一线性公式自动升到 ≤8 MiB（1_310_720 → 5 MiB、2_097_152 → 8 MiB），且显式配置语义正式化（12 MiB 封顶）。若拍板要给 1M 档位即时松绑，须抬乘数或天花板——不推荐：4 MiB 重放文本已约等于子进程 1M token 窗口的文本容量，再大更早撞子进程压缩点，收益存疑而 413 行为面变化坐实。
2. **进程池必须改造而非搬运**（dhls201 五条继续约束）：2991 `436731b` 已适配 v0.2.8 teardown，但其 `conv.runnerDir = worker.root`（runner 目录共享给 conv，`:232`）与另一处**无 force** 的 `killTree`（`:330`）与 v0.2.7 的 force-kill 竞态治理相悖；桥回收与槽位语义也要与 `bridgeTtlMs`/`maxSessions`/`parkedTtlMs` 重新对齐。v0.3 六条前置条件改为 W-1 的**设计约束（验收另列，见 W-1.3）**，不再声称「硬门」——W-1 顺延 0.2.11，届时三条缺口（per-worker `VIBE_HOME` 隔离、`session/close` 清零 usage 基线且跨 conv 不串账、parked 工具调用期间保持 lease）必须已落进 W-1.3 第 11–13 条。
3. **池与 session/load 不冲突**（v0.2.9 W-12.1 的交叠担忧可解）：会话落盘在按 key 的 `stableSessionsDir`（`config.mjs:113-116`），子进程只是执行者；池化后 resume = lease 任意温 worker + `session/load`，语义不变，省掉的是冷启动。
4. 真机两项（v0.2.9 W-5 六项 + `-31012` 的 `data.model`）继续只有用户明确授权才跑。
5. **CLI 版本下限（W-6，P1 修复）**：社区 0.1.15 的现场故障（gandli：6 个模型全部 400 `Unknown model: … Available: mistral-medium-3.5`）根因是 PATH 上留着旧 `vibe-acp`（≤3.1.2 默认关闭模型目录，只认识 Medium 3.5）。本仓同样不校验隐式副本版本（`src/acp/config.mjs:411-463` 只取「第一个存在且可执行」），安装器钉的 3.2.0 也只在用户点「安装」时才落地。W-6 给隐式候选加版本下限 3.2.0，显式 `vibeAcpPath`/`VIBE_ACP_CMD` 永不静默替换。
6. **模型列表以子进程实际提供为准（W-7，P1 修复）**：社区 0.1.16 的口径是对的——列出的模型必须是运行中的 vibe-acp 真能跑的。本仓列表是目录驱动（`index.mjs:688-704` → `loadModels`），`configOptions` 只取了 `thinking`（`runtime.mjs:730-738`），`model` 选项里的 offered 列表被丢掉。W-7 把它收下来，按「签名一致时 offered 优先、目录补窗口/图像」对账并持久化一次。
7. **自装触发面（F5，已拍板）→ 方案 B：请求路径永不自装。** 现状 `installVibeAcp` 全仓只有 `index.mjs:434-441`（`auth.cli.install`，用户点「安装」）一个调用点。把它接进请求路径等于「发一条聊天消息 → 下载 ≤256 MiB（`install.mjs:16`）并解压到插件目录」，与本仓「不擅自改用户环境」冲突，abort 也赶不上正在写临时文件的下载。「一个副本都没有」的机器今天得到 `CLI_NOT_FOUND/500` + `auth.cli.manual`，是可操作的正确引导，不是回归；W-6 修的是**过旧的隐式副本**，与自装无关。**因此 0.2.10 不引入 `ensureVibeAcp`，连骨架都不留**；`autoInstallCli`（默认 `false`、需显式确认、单飞、失败冷却）仅作 **0.2.11 候选（非承诺）**记入 W-5 第 9 条。

### 0.1 参考快照（2026-12-16 复核）

| 仓库 | HEAD | 与本仓关系 | 本轮结论 |
|---|---|---|---|
| `magpie-mistral-pool-2991`（本地 `D:\\workspaceAI\\magpie-mistral-pool-2991`） | `436731b`（父 `fa85444` = v0.2.8） | 移植 dhls201 `3e70dba` 池，8 文件 +946/−17 | 无新提交；W-1 起点与改造清单不变（§2 W-1），**顺延 0.2.11**；本仓 `main` 无 `src/acp/process-pool.mjs`（`git log --all` 为空），施工只从该 fork 取 |
| `magpie-mistral-vibe-shenge` | `038117a`（v0.3.6） | fork v0.1.5 + 9 独有提交（7 实质 + 2 chore） | 无新提交；`79db948` 公式 → W-2 不变 |
| `magpie-mistral-pool-dhls201` | `3e70dba`（branch `resident`） | 池的原始来源 | 无新提交；五条不可合并理由继续约束 W-1 |
| 社区 `plugins` mistral-vibe | `29812460` = **0.1.16** | 社区官方插件 | 0.1.15（版本下限 + 自带副本）→ W-6；0.1.16（offered 对账）→ W-7 |
| `mistral-vibe` CLI 上游 | `c4b1c91a` = **3.2.4** | 协议参照 | `vibe/acp` 仅 `entrypoint.py` +7/−1（内部输出丢弃模式），协议面不变；安装器仍钉 3.2.0 |
| `MistralVibe2API`（handsomezhuzhu） | `06ea12c` | 直连/归属块对照 | 3 个新提交只跟版本与归属块形状（`session_id` 必须是 CLI 的 UUID）；本仓不发归属块 → 观察项（W-8） |
| `pi-mistral-pool` / `magpie-mistral-code` / `magpie-mistral-middleware` | `cb01388` / `1836fbd` / `927fada` | 历史参考 | 无新提交；注：`magpie-mistral-code`（`1836fbd`）是 ShenGE 线（`038117a`）历史中的旧点，**不构成第二条独立佐证** |

### 0.2 发版切分（已拍板：方案 A）

W-6/W-7 是修复性质（真实用户故障：模型全部不可用 / 列出跑不了的模型），W-2 小且独立；W-1 池是本版最大的重构，且其自身 §6.2 第 3 条已承认「2991 池从未真机跑过」。**拍板：方案 A。**

- **0.2.10 = W-6 + W-7 + W-2 + 文档**：测试 315 → **344–350**，`npm pack` **22 文件**不变。
- **W-1 顺延 0.2.11**（或并入 0.3.0 能力面）：届时按 W-1.3 的 13 条验收施工，N-C 三条为前置。
- 备选（未采纳）：全量进 0.2.10，代价是发版周期被池的施工与 20 轮稳定性验证拉长。

## 1. 范围与优先级

| 编号 | 级别 | 内容 | 施工面 |
|---|---|---|---|
| W-1 | P1（**顺延 0.2.11**；不进 0.2.10） | opt-in 进程池（2991 `436731b` 为底改造） | 新增 `src/acp/process-pool.mjs`；`runtime.mjs`、`pool.mjs`、`index.mjs`、`package.json` |
| W-2 | P2 | replay 预算随模型窗口缩放 + 显式 12 MiB 封顶 | `src/acp/openai.mjs`、`src/acp/runtime.mjs` |
| W-3 | 门控 | 真机补账（剩余 3 项） | `docs/real-machine-2026-12.md` |
| W-4 | 前置 | 开工前上游复核 | 无代码 |
| W-5 | 记录 | 不做清单（含 `autoInstallCli` 候选） | 文档 |
| W-6 | **P1** | CLI 版本下限 3.2.0（含 `probeCliInstalled` 改造与 `pickVibeAcp` 返回形状） | `src/acp/config.mjs`、`src/acp/pool.mjs`、`index.mjs` |
| W-7 | **P1** | 模型列表以运行中的子进程为准（offered 对账 + 默认模型自愈） | `src/acp/runtime.mjs`、`index.mjs`、`src/core.mjs` |
| W-8 | 观察 | 上游动向记录（MV2 / 社区 / CLI 3.2.4） | 文档 |

0.2.10 的施工范围（已拍板）= **W-6 + W-7 + W-2** + 文档（+ W-3 授权后）；W-1 整体顺延 0.2.11。

## 2. 实施项

### W-1 opt-in 进程池（P1，**顺延 0.2.11**；不进 0.2.10）

**目标**：把「每会话一个子进程」换成「每个 key 一个固定 worker 池」，省掉冷启动；默认关闭，关闭时与 v0.2.9 逐字节一致。

**1.1 起点与必改点**

- 源：本地 `D:\workspaceAI\magpie-mistral-pool-2991`，`436731b`（父 `fa85444` = v0.2.8），`src/acp/process-pool.mjs` 实测 349 行。本仓 `main` 无该文件（`git log --all -- src/acp/process-pool.mjs` 为空），施工只从该 fork 取，不做跨仓 merge。
- 必改 1（原 `:232` `conv.runnerDir = worker.root`）：runner 目录归 worker 生命周期，不归 conv。池模式下 `#reset` 只 `release` 不杀进程；所有终止路径 **force-kill 并等 exit 后再删根**（对齐 v0.2.7 teardown 口径）。
- 必改 2（原 `:330` 无 force 的 `killTree`）：统一 `{ force: true }`。
- 必改 3（F11）：worker spawn 必须走 W-6 的 `pickVibeAcp`（否则绕过 3.2.0 下限，见 `runtime.mjs:547`）；warmup **只 `initialize`，不 `session/new`**（原 `:214` 建会话、`:31-32` 的 prewarm 默认 `mistral-medium-latest`，对 Free/Pro 会被 `-31012` 直接拒）；预热档案取账号目录里的模型。
- 必改 4：pooled mount 豁免 `bridgeTtlMs` 空闲回收（温 worker 被 mount 回收等于报废），改由池自管 idle 驱逐；`maxSessions`（`runtime.mjs:536`）、`parkedTtlMs`（`turn.mjs:13` 常量 30 min）、孤儿回收的作用对象仍是 conv，池不绕过。
- 上限：子进程总数 = `maxBridges`（`index.mjs:343`，默认 4）× `processPoolSize`（默认 1），须写进 README 与 release notes。

**1.2 设计**

- 池归 `AcpBridge` 所有（与 key 一一对应），**不做跨 key 共享**。
- 会话 → worker 的绑定只在 lease 期间存在；`session/load` 语义不变（会话落盘在 `stableSessionsDir`，`config.mjs:113-116`，子进程只是执行者）。
- 默认 0（关闭）；关闭时不得新增子进程、日志或时序差异。

**1.3 验收（13 条）**

1. 默认关闭：全量测试全绿，runtime 主路径 `git diff` 只有新增分支。
2. **语义等价（N-D）**：「关闭」与「`processPoolSize: 1`」的输出、错误码、会话行为一致；允许的差异**只有**「首请求不冷启动」与新增 `pool` stats 段/日志，其余（子进程数上限、503 语义、usage 记账）逐项比对。
3. 两会话并发 → 各自 lease，互不干扰；第三个请求排队，不新开子进程。
4. lease 超时返回 503（沿用槽位语义），不是 500。
5. `#reset` 后 worker 存活且可复用（PID 不变）。
6. worker 崩溃 → 下一次 lease 重 spawn；旧会话条目按 `#forgetSession` 清理。
7. 空闲驱逐：超过池 idle 时间后 worker 退出、目录删除（`waitForGone` 轮询，不用固定 delay）。
8. 桥回收（`bridgeTtlMs`）只在池关闭时生效；池模式由池自管。
9. 本机 20 轮连续收放 + CI 9/9 首跑全绿。
10. 子进程总数不超过 `maxBridges × processPoolSize`。
11. **per-worker `VIBE_HOME` 隔离（N-C）**：两个 worker 的临时家与会话目录互不重叠，一个被 `#reset` 清理不影响另一个；`session/load` 只在自己的家内命中。
12. **`session/close` 清零 usage 基线（N-C）**：换会话后首轮 `prompt_tokens` 不继承上一会话的累计值，跨 conv 不串账（对照 `runtime.mjs:1556` 的 `reportedUsage` 重置）。
13. **parked 工具调用期间保持 lease（N-C）**：`finish_reason: tool_calls` 后 worker 不被 idle 驱逐，工具结果回传仍落在同一 worker。

不做的：跨 key 共享、池内会话迁移、按 RAM 自适应缩容（会动 503 契约）。

### W-2 replay 预算随窗口缩放（P2）

**2.1 现状锚点**

- `openai.mjs:12` `DEFAULT_MAX_REPLAY_BYTES = 4 MiB`；消费点 `:282`、`:336`（`checkImageBudget` 的 `maxTotalBytes`）、`:356`（`toPromptBlocks` 缺省）。
- `runtime.mjs:142-148` 构造期常量（`maxReplayBytes` / `maxImageBytes` / `maxTotalBytes`），消费点 `:366-367`、`:374-385`、`:382`。

**2.2 设计**

- `openai.mjs` 新增纯函数 `replayBudgetOf(maxContextLength, explicit)`：
  - `explicit > 0` → `min(12 MiB, explicit)`；
  - 否则 `min(8 MiB, max(4 MiB, ctx × 4))`；
  - `ctx` 非有限/缺失 → 4 MiB。
  - 缺省参数不改（仍指 `DEFAULT_MAX_REPLAY_BYTES`）。
- 预算从构造期常量改为 per-conv：`#open` 里按该会话 spec 算 `conv.maxReplayBytes`。**F8**：`runtime.mjs:564-573` 现在丢弃 `prepareVibeHome` 的返回值，改成 `const { spec } = prepareVibeHome(...)`；`spec.maxContextLength` 已由 `config.mjs:175/:233` 算好，**不新增第二次解析**。
- 三个消费点改读 `conv.maxReplayBytes`；`maxImageBytes` 保持共享（与模型无关）；`maxTotalBytes` = `conv.maxReplayBytes + maxImageBytes + 64 KiB`。
- 已知档位逐字节不变：262_144 → 4 MiB，1_048_576 → 4 MiB。真实收益：`ctx > 1 MiB` 按线性升到 ≤8 MiB（1_310_720 → 5 MiB，2_097_152 → 8 MiB）；显式 > 12 MiB 现在封顶 12 MiB（**W-2 自身唯一的行为变化**；0.2.10 另两条用户可见变化见 §3，双语明示）。

**2.3 验收**

- 公式表：`0` / 负数 / `NaN` / 缺失 → 4 MiB；262_144 → 4 MiB；1_048_576 → 4 MiB；1_310_720 → 5 MiB；2_097_152 → 8 MiB；4_194_304 → 8 MiB；explicit 8 MiB → 8 MiB；explicit 16 MiB → 12 MiB。
- 集成：1M 模型的 `toPromptBlocks` 仍按 4 MiB 判 413（逐字节一致）；2M 造型模型（fixture 目录）按 8 MiB 放行。
- `maxImageBytes` 不随模型变化。

### W-3 真机补账（门控）

- **已完成**（`docs/real-machine-2026-12.md`，2026-12-13 轮）：`usage_update._meta` 齐全、`session/load` 的 thinking 语义、换 effort 不换 PID、桥回收后 load 接回 —— 4 项通过。
- **未触发**：3.1.5 能力位（本机 3.2.0；W-6 下限落地后已基本无现场，仅留记录）、`-31001` + `data.reason` 分流（无法主动触发）。
- 本版补账三项：① `-31012` 线上是否带 `data.model`（只影响 `modelDeniedUntil` 记账键）；② 池模式冒烟（仅 0.2.11，fixture 证不了真子进程）；③ 旧 CLI 路径（若机器上有 3.1.2，验证 W-6 跳过它、并按 manual 引导而非自装）。
- 三项均需用户明确授权，消耗少量 Vibe 额度。

### W-4 开工前上游复核

开工第一个提交前重新 fetch 并记录：社区 `plugins`（>0.1.16?）、`mistral-vibe` CLI（>3.2.4?，重点 `vibe/acp` 协议面与错误码）、`MistralVibe2API`（>06ea12c?）、ShenGE（>038117a?）、2991（>436731b?，重点池是否有新提交）、dhls201（>3e70dba?）。任何协议面变化 → 先改计划再施工。安装器仍钉 3.2.0。

### W-5 不做清单

沿用 v0.2.9 已闭合的结论，本版新增/重申：

1. **不整仓合并社区插件**：协议不同（社区在插件内自建 ACP 中继 + 一小时保活；本仓是宿主内桥 + `bridgeTtlMs`/`parkedTtlMs` 调度），只吸收 W-6/W-7 两处口径。
2. 不采纳 MV2 的归属块 / UA 指纹（红线：不伪造客户端）。
3. 不采纳 MV2 的自由字符串 `session_id`（Vibe 要求 CLI 的 UUID；本仓 sessionId 全部来自子进程，天然合规）——只记观察（W-8）。
4. 不为已知档位（262K / 1M）抬 replay 预算（见 §0 第 1 条）。
5. 池不做跨 key 共享、不做 RAM 自适应缩容。
6. 不跟随社区「主对话 1 小时 / 一次性 10 分钟 / >8 对话先出一次性」保活策略：本仓由 `parkedTtlMs`（30 min）+ 池 idle 决定，避免双轨调度。
7. 不把 `-32602` 全量改 400：只对模型不可用（W-7.4）生效。
8. 不改 `clientInfo`、不发归属信息、不动安装器钉的版本与五平台哈希。
9. **请求路径不下载（F5 拍板）**：0.2.10 不引入 `ensureVibeAcp`。`autoInstallCli`（默认 `false`、需显式确认、单飞、失败冷却）列为 **0.2.11 候选，非承诺**；若将来要做，必须满足三条：显式开启、下载前有一次可见确认、失败冷却不与单飞混用。

### W-6 CLI 版本下限（P1）

**6.1 现状与故障**

- `config.mjs:411-463` `resolveVibeAcp` 只取「第一个存在且可执行」，**无版本探测**；`install.mjs:13` 钉 3.2.0，但只在用户点「安装」（`index.mjs:434-441`）时落地。
- 旧 `vibe-acp`（≤3.1.2）默认关闭模型目录，只认识 Medium 3.5 → 目录里的模型全部 400 `Unknown model`。上游 `_retired_medium_3_5.py:21-31` 也写明「目录关闭时计划未知」。
- `probeCliInstalled`（`pool.mjs:120-152`）内部自调 `resolveVibeAcp`（`:123`）、`stdio:'ignore'`、只判 `code === 0`；而 `index.mjs:370-373` 的 `probeAcp` 就是它 → **不改这里，计划自己的验收（旧副本 `installed === false`）必然失败**（F4）。

**6.2 设计**

- `config.mjs` 新增：
  - `vibeVersionOf(binary, { args, timeoutMs })`：用 `cmdShimArgv`（`:515`，F14：Windows `.cmd` shim 必须复用）启动 `--version`，取首个 `\d+\.\d+\.\d+`；失败/超时/非零/**不答** → `null`。
  - `pickVibeAcp({ vibeAcpPath, minVersion = '3.2.0', env })` → **返回 `{ binary, version, meetsFloor }`（N-E）**：候选顺序 = 插件自带副本（`ownVibeAcpPath`）→ `~/.local/bin` → PATH 裸名，取第一个「存在且 `meetsFloor`」。显式 `vibeAcpPath` / `VIBE_ACP_CMD` **原样返回、不替换**（版本不足只 `warn` 一次，`meetsFloor` 如实报 `false`）；全部 too-old → **返回最旧可用副本 + `warn`（`meetsFloor: false`），探测阶段绝不返回 null**（红线：不掐死功能）。
  - 版本缓存按「解析后的绝对路径」记，提供 `clearVibeVersionCache()`；`resolvedAcpCache` **不得**被 `pickVibeAcp` 复用（否则旧 PATH 副本被缓存后漏回）。
- `pool.mjs`：`probeCliInstalled` 改为接受**已解析 binary**，内部不再自调 `resolveVibeAcp`，`cmdShimArgv` 保留。四个调用点全部对齐：`index.mjs:433`（`auth.cli.installed`）、`:435`（install 早退）、`:453`（钉版本装后探测，20 s）、`:507-512`（uv 装后探测，同时清 `acpUnavailableUntil` / `acpBinaryProbe` / 版本缓存）。`auth.cli.installed` 直接用 `meetsFloor`，不再二次探测。
- **不引入 `ensureVibeAcp`**（§0 第 7 条）：请求路径永不自装；无任何副本时走既有 `CLI_NOT_FOUND/500` + `auth.cli.manual`。
- `auth.cli.manual` 文案补「≥ 3.2.0」。

**6.3 验收（7–9 条）**

- 旧副本（fixture 假 `--version` 输出 3.1.2）→ `auth.cli.installed === false`，`pickVibeAcp` 跳过它并返回下一个候选。
- 显式 `vibeAcpPath` 指向 3.1.2 → 仍使用它（不替换），只 `warn`，`meetsFloor: false`。
- 全部 3.1.2 → 返回最旧可用（`meetsFloor: false`），请求不因版本探测失败而 500/503。
- `--version` 不答 / 超时 / 非零退出 → 视为「版本未知 = 不满足下限」（隐式候选跳过），且**不**阻断显式路径。
- 版本缓存按绝对路径命中；uv 装后 `clearVibeVersionCache()` 与 `acpBinaryProbe` / `acpUnavailableUntil` 同时失效。
- 请求路径**零下载**：无副本时只报 `CLI_NOT_FOUND`，不发起任何 HTTP。

### W-7 列表以运行中的子进程为准（P1）

**7.1 现状与故障**

- 列表是目录驱动：`index.mjs:688-704` → `loadModels` → `withVariants`；`runtime.mjs:730-738` `#noteConfigOptions` **只取 `thinking`**，`model` 选项被丢（上游 `vibe/acp/utils.py:227-246` `build_model_config`：`value=model.alias`、`field_meta.thinking_levels`、`requires is None` 才进列表）。
- 后果：列出该子进程/该计划跑不了的模型（Free/Pro 的 Medium 系列被 `-31012` 拒），第一个请求才报错。

**7.2 设计**

- **采集**：`#noteConfigOptions` 同时收 `model` 选项 → `{ id, currentValue, options: [{ value }] }`。落盘 `{ catalogSig, collectedAt, preferred, models: { <alias>: { thinking: [...] } } }`。
- **签名来源（N-A）**：签名一律取 `loadModels` 的**未收窄输出**（模型 id 集合排序后取 hash），不读任何 `vibeHome`。`runtime.mjs:549-553` 的家是 per-conv 临时目录、`#reset` 在 `:1558-1560` 连同 `runnerDir` 一起删，用它当基准永远算不出签名。
- **签名存放（R1）**：与桥生命周期**解耦**——放 `bridgePool` 内的 `Map<key, sig>`（等价实现：由 `index.mjs` 向 runtime 注入 `catalogSignature(key)` 读取器）。`provider.models` 每次算出未收窄签名就写一份；采集时按 key 读并**定格**；桥被 `bridgeTtlMs` 回收后签名仍在；从未列表 → `''`（不可信、不收窄）。**不得**依赖 `peekBridge(key)`——`peek` 只返回活桥（`src/acp/pool.mjs:102-104`；`index.mjs:369` 仅是解构），否则收敛条件会被「打开选择器时桥恰好还活着」绑住。
- **落盘（F9）**：`<base>/<keyId16>/offered-models.json`（与 `stableSessionsDir` / `session-map.json` 同构，`config.mjs:113-116`、`runtime.mjs:121-130`），不写全局根（多 key 会串号）。
- **对账门槛（三条同时成立才收窄，F2 + N-F + R3）**：
  1. 引擎门控：**原样复用 `index.mjs:250` 的三条件** `contextShaping() && engine !== 'direct' && !(engine === 'auto' && keyType === 'api')`；
  2. 落盘签名 == 刚才 `loadModels` 算出的签名；
  3. **当前列表未带 `Symbol.for('magpie.fellBack')`**——两次都回落时两侧签名同为静态表 hash、会误判相等，必须用这条拦住（`core.mjs:34-46` 的现成标记）。
- **收窄规则**：只保留「别名 ∈ offered」的模型；`mistral-vibe-cli-latest` / `-with-tools` 跟随其目标别名（Medium）一起进出；`mistral-vibe-cli-fast` 指向 small，**不可**因无 offered 就盲删；留下的模型字段仍由目录补（窗口/图像），offered 只做集合过滤。重建 map 必须**保留 `magpie.fellBack`**（以原 map 为基删除，或对新 map 重新 `markFallback`）；`core.mjs:338-344` 的「keep them selectable…」注释同步改。
- **默认模型（N-B / R2）**：只在 `runtime.mjs:240` 改——`request.model || this.options.defaultModel || this.#preferredModel() || 'mistral-medium-latest'`。`#preferredModel()` 读 per-key `offered-models.json` 的 `preferred`（按文件 mtime 缓存）；**必须在 `:240` 读**，因为 `:249` 的 `resolveModelSpec` 与 `#open` 的 `conv.model = model`（`:657`）都在其后。`preferred` 取「`model` 选项的 `currentValue` → offered 首个 → 空」。**`:1207` 不改**：它读 `conv.model`，而 conv 在 `:657` 必已赋值，字面量只作最后兜底，补注释「正常不可达」。
- **thinking 合并（F10）**：`withVariants` 优先级写死为「活桥 `offeredThinking`（该模型真跑过才有）→ 落盘 `offered-models.json` 的 `thinking` → 静态表 `staticThinkingLevels`」。
- **错误码（7.4）**：模型不可用（`-32602` / `-31012`）统一归 400（可见变化，见 §3）；`classifyAcpError` 对 4xx 已返回 `'other'`（`src/auto.mjs`），不新增冷却、不回落直连。

**7.3 验收（14–18 条）**

- offered 含 medium → 列表与今天一致（不误删）。
- offered 不含 medium（Free/Pro fixture）→ 列表不含 `mistral-medium-latest` / `mistral-medium` / `-3.5`，且不带 `model` 的请求落到 offered 首个。
- **冷启动收敛（R1）**：列表 → 会话 → 列表 → 会话，第二次 `session/new` 之后列表必须收窄；中途让 `bridgeTtlMs` 到期（桥被回收）也要成立。
- **桥回收后的默认模型（N-B）**：无活桥时不带 `model` 的请求仍落到 offered 首个（`preferred` 来自文件，不来自内存）。
- **回落门槛（R3）**：两次列表都带 `magpie.fellBack`（两侧签名相同）→ **不收窄**。
- **真实路径签名（N-A）**：只喂 `loadModels` 输出、不喂 `vibeHome`，断言收窄发生（防止「fixture 绿、线上空转」）。
- `engine: 'direct'` 或 auto+API key → 落盘文件存在也不收窄。
- 签名不匹配（目录换过 / 从未落盘）→ 不收窄。
- 收窄后仍带 `magpie.fellBack`（非枚举断言，照 `core.test.mjs:245-251` / `plugin.test.mjs:766-784`）。
- 两个 key 并发 → 各自 `<keyId16>/offered-models.json`，互不覆盖。
- thinking 三来源优先级各一条用例。

### W-8 观察记录（不施工）

- MV2 `06ea12c`：版本/UA 常量 + `session_id` 必须是 CLI 的 UUID（其 `core.mjs:209-236` 形状注释）+ CI。本仓 sessionId 全部来自子进程 → 无动作。
- 社区 0.1.16 保活策略（主对话 1 小时、一次性 10 分钟、>8 对话先出一次性）→ 本仓是 `parkedTtlMs`（30 分钟）+ `maxSessions`（8）+ `#evictIdle` 纯 LRU，本版不采纳（W-5 第 6 条）。
- 社区 0.1.10 README 的会话回退：插件对 vibe-acp **自称 Mistral 的 VS Code 扩展**以拿到消息 id，再把同一会话「回退到开头、整段重发」命中提示缓存。这与红线 2（不伪造 `clientInfo` / 指纹）直接冲突，**明确不采纳**；本仓的等价能力是 digest 前缀 + `softRebuild`（`trailingSplit`，`runtime.mjs:531-549`）——历史被改写时重建尾部而不是回退，代价是少命中一段缓存。
- 社区 0.1.16 的请求路径自装（本机无 3.2.0+ 时自动把 3.2.0 装进插件目录）与 §0 第 7 条方案 B 相反，**明确不采纳**：无副本仍是 `CLI_NOT_FOUND` + manual 引导；将来的 `autoInstallCli`（默认 false）只作 0.2.11 候选。
- 社区会话 key =（会话、子 Agent、系统提示）三元组；本仓 `#conversationKey` 只有 `x-session-id`/`x-affinity` + 车道（`runtime.mjs:432-438`）。同一会话内切换子 Agent（system 不同）会因 fingerprint 变化反复 `session/new`，属冷启动浪费。**候选 0.2.11**（与池/会话分桶一起评估），本版不动。
- 社区 >8 对话先让出一次性请求（优先级驱逐）；本仓 `#evictIdle` 按 `lastUsed` 纯 LRU。**候选 0.2.11**（池化后引入交互/一次性双优先级），本版不动。
- 社区 `plugins` 已到 0.1.17（`c093b02e`）：`d18eb18a` 只改 `packages/mistral-vibe/anthropic.mjs` 的 `toolsDoc` 文案 + 单测 + 版本号，与本版无关。
- `vibe` 3.2.4 的 `vibe/acp` 仅 `entrypoint.py` +7/−1（`--internal-output-discard`），协议面不变；安装器仍钉 3.2.0。

## 3. 红线

不得触碰（除 W 项明示）：

1. **协议面**：请求/响应形状、`clientInfo`、MCP 桥的端口与鉴权路径。
2. **归属**：不发归属块、不伪造聊天 UA / 客户端指纹、不改 `x-magpie-*` 之外的头。
3. **安装器**：`VIBE_VERSION` 仍 3.2.0、五平台 SHA-256 与 256 MiB 上限不变（W-6 只改「选哪一个」，不改「怎么装」）。
4. **请求路径不下载**（F5 拍板）：任何请求处理链上都不允许触发 `installVibeAcp` 或等价下载；无副本只报 `CLI_NOT_FOUND`。
5. **不做 npm publish**（GitHub-only 分发）。
6. **不重开已闭合项**：缓存前缀稳定、温热重放、`REPLAY_OVERFLOW`、`CONTEXT_WINDOW` 重建、per-turn usage 增量、compact 车道、`getBridge` 动态取桥、abort 语义、`CLI_NOT_FOUND`/500、`classifyAcpError` 状态码优先、`IMAGE_BUDGET_EXCEEDED` 413、cmd 元字符转义、孤儿 turn 回收、`parked` 回收。
7. **池默认关闭时**，行为、日志、子进程数与 v0.2.9 逐字节一致（仅 0.2.11 相关）。
8. **默认模型不得回落到 offered 外的模型**（W-7.2 的硬约束，Free/Pro 现场的下一条错误就出在这里）。

**发布说明必须逐条写的用户可见变化（F12）**：

- **W-6**：隐式旧副本（<3.2.0）不再被使用（改用自带副本或跳过）；显式 `vibeAcpPath` / `VIBE_ACP_CMD` 不替换，只 `warn`；无任何副本时仍是 `CLI_NOT_FOUND` + manual 引导，**不会下载**。
- **W-7**：模型列表可能变短（Free/Pro 上 `mistral-medium-latest` 可能消失，`mistral-vibe-cli-latest` 随之消失）；不带 `model` 的请求默认模型可能变（取 offered 首个）；模型不可用从 `-32602` 改 400。
- **W-2**：显式 `maxReplayBytes > 12 MiB` 现在封顶 12 MiB（其余档位不变）。

## 4. 提交顺序

**0.2.10（方案 A，已拍板）**：

1. `docs: plan the 0.2.10 follow-ups`（本文件入库；W-4 复核结果写进提交说明或紧随的 docs 提交）
2. `fix(acp): honour a minimum CLI version before spawning`（W-6 全部：`vibeVersionOf` / `pickVibeAcp` 返回形状 / `probeCliInstalled` 四调用点 / 版本缓存失效；**无自装**）
3. `fix(models): list the models the running CLI actually offers`（W-7 全部：采集 / 签名按 key 解耦 / per-key 落盘含 `preferred` / 三重门槛收窄 / 默认模型 / thinking 合并 / 400）
4. `feat(acp): scale the replay budget with the model window`（W-2）
5. `docs: document the CLI version floor and the offered-model list`（README 双语 + `auth.cli.manual` ≥3.2.0；F13）
6. `docs: document the replay budget formula`
7. `chore: release 0.2.10`

**0.2.11（W-1，顺延施工）**：

8. `feat(acp): add the process pool module`（模块 + fixture + 测试，独立全绿，不进 runtime 主路径）
9. `feat(acp): run sessions on pooled workers`（runtime 接线：`#open`/`#reset`/`#sweep`/`#evictIdle`）
10. `docs: document the pool options`

每个提交独立全绿；W-3 真机在授权后插在 release 之前或之后均可。

## 5. 测试矩阵

| 面 | 新增用例 | 落点 |
|---|---|---|
| W-6 版本下限 / 四调用点对齐 / 版本缓存与未知版本兜底（无自装） | 7–9 | 新增 `test/acp-cli-version.test.mjs` + `plugin.test.mjs` |
| W-7 offered 对账 / 真实路径签名 / 桥回收后 `preferred` / `fellBack` 门槛 / thinking 合并 | 14–18 | 新增 `test/acp-offered.test.mjs` + `plugin.test.mjs` + `core.test.mjs` |
| W-2 预算公式 + 集成 | 8 | `test/acp.test.mjs` |
| **0.2.10 小计** | — | 315 → **344–350** |
| W-1 池（0.2.11） | 18–25 | 新增 `test/acp-pool.test.mjs` + `acp-orphan.test.mjs` |
| **含池小计** | — | 315 → **362–375** |

- 基线：**315 / 315**（审方 2026-12-17 复测，58.7 s，0 skip）。
- `npm pack --dry-run`：0.2.10 **22 文件**（110,850 B / 解包 349,796 B，与基线和 `publish.md:14` 一致）；含池 **23 文件**（新增 `src/acp/process-pool.mjs`）。
- 兼容门：W-6/W-7 在「无 offered、无旧副本、`engine: 'direct'`」三态下，既有 315 条语义不变；W-2 对 262_144 / 1_048_576 两档的 413 判定逐字节不变。
- 池模式（0.2.11）：本机连跑 20 轮 + CI 9/9 首跑（含 macOS `node 22`；`acp-orphan` 的活跃流用例按 v0.2.9 W-1 口径保持宽松计时）。

## 6. 自审

### 6.1 已实测锚点（2026-12-17，HEAD `20ee74d`）

| 锚点 | 内容 |
|---|---|
| `src/acp/runtime.mjs:240` | `request.model \|\| options.defaultModel \|\| 'mistral-medium-latest'`（W-7 默认模型唯一改点；`defaultModel` 全仓只此一处读、零处写） |
| 同上 `:657` / `:1207` | `conv.model = model` 在 `#open` 内；`:1207` 的 `conv.model` 兜底因此正常不可达（R2） |
| 同上 `:547-550` / `:549-553` | `resolveVibeAcp` + `mkdtempSync` + `conv.runnerDir`（W-1 必改 1；也是 N-A 禁用临时家的依据） |
| 同上 `:1558-1560` | `#reset` 连 `runnerDir` 一起删（N-A） |
| 同上 `:130` / `:141` | `catalogKey = keyId.slice(0,32)` / `offeredThinking = new Map()` |
| 同上 `:730-738` | `#noteConfigOptions` 只认 `id === 'thinking'`（W-7 采集缺口） |
| 同上 `:740-751` | `#thinkingOptionOffered` 要求 `options.length > 0`；`#thinkingOptionDefinitive` 认空数组 |
| 同上 `:760-786` / `:774-777` | `#waitForCatalogOptions` / `#catalogOnDisk`（仅用于等目录，不用于收窄基准）/ `#catalogWaitMs`（`>= 0`） |
| 同上 `:562` / `:564-573` | `conv.tools = tools` 先于 load；`prepareVibeHome` 返回值被丢弃（F8） |
| 同上 `:142-148` / `:1556` | 构造期预算常量（W-2）/ `reportedUsage` 重置（W-1.3 第 12 条对照） |
| `src/acp/openai.mjs:12` / `:282` / `:336` / `:356` | 4 MiB 缺省与三个消费点 |
| `src/acp/config.mjs:113-116` / `:175` / `:233` | `stableSessionsDir` / `prepareVibeHome` 返回 `{ spec, thinking }` |
| 同上 `:411-463` / `:515` | `resolveVibeAcp` 无版本探测 / `cmdShimArgv`（F14） |
| `src/acp/pool.mjs:120-152` | `probeCliInstalled` 自调 `resolveVibeAcp`（`:123`）、只判 `code === 0`（F4） |
| `src/acp/install.mjs:13` / `:16` | 钉 3.2.0 / 256 MiB 上限 |
| `index.mjs:250` | `contextShaping() && engine !== 'direct' && !(engine === 'auto' && keyType === 'api')` 三条件（N-F 原样复用） |
| `index.mjs:343` / `:369-373` | `maxBridges` 默认 4 / `peek: peekBridge` 只返回活桥（R1 依据）/ `probeAcp` |
| `index.mjs:433` / `:435` / `:453` / `:507-512` | 四个探测调用点（F4 全部对齐） |
| `index.mjs:389-396` | `withVariants` 只读活桥 `offeredThinking`（F10） |
| `index.mjs:688-704` | `provider.models` → `loadModels` → `withVariants`（W-7 落点） |
| `src/core.mjs:34-46` / `:338-345` | `markFallback` 非枚举 symbol（R3 门槛）/ CLI 别名注释与三个别名 |
| `src/core.mjs:191-251` | 静态两档窗口 262_144 / 1_048_576（W-2 零变化依据） |
| 2991 `src/acp/process-pool.mjs` | 349 行；`:232` 共享 runnerDir、`:330` 无 force `killTree`；`:31-32` prewarm 默认、`:214` `session/new` |
| 上游 `vibe/acp/utils.py:227-246` | `build_model_config`：`value=model.alias`、`field_meta.thinking_levels`、`requires is None` 才进 offered |
| 上游 `_retired_medium_3_5.py:21-31` | 8 个退役名（Free/Pro 拒）；`mistral-vibe-cli-fast` 不在名单 |

### 6.2 未验证（施工时确认）

1. `vibe` 3.2.4 实跑：只核到 `--internal-output-discard` 存在于 `entrypoint.py`，运行行为未验。
2. `-31012` 线上是否带 `data.model`（不影响分类，只影响记账键）。
3. 2991 池从未真机跑过：排队超时应答码、失败替换冷却时长、mount 归 worker 的接线形态，施工时双向核对定稿。
4. 池模式下真实子进程的 `session/close` 时长与 mount 复用行为（fixture 证不了 → W-3 第 ② 项）。
5. 本机无 3.1.2 旧副本 → W-6 的旧副本路径只用 fixture 验；真实旧 CLI 行为留 W-3 第 ③ 项。
6. `--version` **不答**（挂起/输出非语义文本）的旧副本形态：只用 fixture 造，真机是否常见未知。
7. Bun 下 W-6/W-7 的新路径（v0.2.6 的 `bun@1.4.5` 临时安装法可复）。
8. 上游本轮未再 fetch（快照 2026-12-16/17）→ W-4 开工前必须重取。
9. 除 `-32602` / `-31012` 外，是否还有别的码携带「模型不可用」语义（3.2.4 只确认 `-31012`）。
10. R1 的冷启动收敛在真机的时序（fixture 覆盖「列表→会话→列表→会话」，真机再观察一次）。

### 6.3 设计取舍记录

1. **签名「采集时刻定格」+ 按 key 存放**：前者防「两侧取同一个当前签名」的恒等退化（F1），后者防「桥回收后无处承载」的长期不收敛（R1）；且必须取未收窄的 `loadModels` 输出，临时 `vibeHome` 在 `#reset` 后不存在（N-A）。
2. **收窄放在 `provider.models` 一处**：`loadModels` 是纯目录读取；收窄要用会话事实、引擎门控与 `fallBack` 门槛（F2/R3）。
3. **`pickVibeAcp` 返回对象而非路径**：全 old 时也要返回可用副本，调用方必须能区分「能用但低于下限」（N-E）。
4. **`pickVibeAcp` 全 old 时返回最旧可用而非 null**：红线「不掐死功能」优先于「不跑旧版本」的洁癖。
5. **请求路径不自装（方案 B）**：在别人磁盘上静默落 256 MiB 二进制与红线冲突；无副本时的 `CLI_NOT_FOUND` + manual 已是可操作引导（§0 第 7 条）。
6. **默认模型只改 `:240`**：`:1207` 读的 `conv.model` 在 `:657` 必已赋值，改它只会制造第二处真相（R2）。
7. **池默认 0 且不做跨 key 共享**：隔离、额度与 503 契约都不允许共享。
8. **W-2 不抬已知档位**：4 MiB 已接近 1M 窗口的文本容量，再抬更早撞子进程压缩点（§0 第 1 条）。
9. **`-32602` 只对模型不可用改 400**：鉴权/参数错误的原语义不动。

## 7. 附：与 v3 的差异

- **两项拍板落地**：§0 第 7 条 → 方案 B（删 `ensureVibeAcp`，`autoInstallCli` 进 W-5 第 9 条）；§0.2 → 方案 A（W-1 顺延，§0 第 2 条降为设计约束）。
- **N-A/N-B/R1/R2/R3 全部写进 W-7**：签名取 `loadModels` 未收窄输出、按 key 与桥解耦、采集定格；`preferred` 入盘且只在 `:240` 读；收窄三重门槛（引擎/签名/`fellBack`）。
- **N-C/N-D 写进 W-1（0.2.11）**：验收 10 条 → 13 条；第 2 条改「语义等价」。
- **N-E/N-F**：`pickVibeAcp` 返回 `{ binary, version, meetsFloor }`；门控原样复用 `index.mjs:250` 三条件。
- **计数重算**：W-6 10–12 → 7–9（删单飞/冷却三条），W-7 12–15 → 14–18（加签名/默认模型/门槛），合计 345–350 → **344–350**；含池 363–375 → **362–375**。
- **连带文字**：§4 提交 2 删「`ensureVibeAcp` 与冷却」；§3 的 W-6 发布说明删「触发一次下载」，新增红线第 4 条；§5 的 W-6 行改「版本缓存与未知版本兜底」。
- **保留未动**：F3/F4 两条 P1、F1/F2/F9/F10/F11/F12/F13/F14/F15/F16/F17 的原始结论，以及 v3 撤回的 F7 与「F5 自相矛盾」。
