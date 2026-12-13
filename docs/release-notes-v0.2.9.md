# Magpie Mistral Pool v0.2.9

本版是收尾小版本：CI 计时稳定性（v0.2.8 唯一真红过的东西）、v0.2.8 观察清单收口，以及 direct / ACP 两条通道的**多 Agent 兼容缺口收口**（修复性质，不开新能力面）。协议面、计费口径、诚实身份、安装器（仍钉 vibe-acp 3.2.0）均不变。

## A. 孤儿回收计时用例去 flake（纯测试改动）

- v0.2.8 CI 首跑（run `48054287830`）仅 `node 22 / macos-latest` 一次计时 flake。本版把 `test/acp-orphan.test.mjs` 的全部墙钟余量治理一遍：固定 `delay(300)` 换成「静默期 ≥250ms 无新进度」的可观测轮询、活跃流用例的孤儿预算提到流时长的 3 倍以上、首字宽限从 1s 提到 3s、`waitForGone` 上限 5s → 15s。
- 产品计时逻辑与默认值**零改动**（`DEFAULT_ORPHAN_TURN_MS` 仍 10 分钟）。验收标准同步收紧：整版 CI 9/9 **首跑**全绿，不再接受 rerun 转绿。

## B. v0.2.8 观察清单收口

- **resume 后 retune 撞会话消失，同请求自愈**：接回持久会话后补发档位时若撞上 `-32602 + data.session_id`（或 vibe 3.2.3 新码 `-31013 SESSION_ENDED`），丢弃映射条目、同请求回落 `session/new` + 全量重放，不再让客户端吃一次失败请求垫底；子进程与连接保持，不 force-kill。
- **vibe 3.2.3 的 `-31012 MODEL_REQUIRES_UPGRADE`**：映射为 typed **403 / `MODEL_REQUIRES_UPGRADE`**（携带上游 data），归类 `model_denied`，复用 v0.2.8 的 403 应答与按模型 30 分钟标记——不回落 $30 API 池、不杀温热子进程。上游把「模型需升级/无权」从 `-31001` 拆出正是为了让它不被当成额度耗尽，本仓口径随之对齐。
- **空档位数组不再算「已提供」**：子进程广告 `thinking` 选项但 `options: []` 时，档位变化走 v0.2.7 的重建路径（respawn + TOML），且不再为这个确定性回答白等目录 15s。
- **目录就绪等待覆盖 swap / resume 路径**：目录迟到时换工具集或接回会话后，档位 retune 也能确定落地（此前会静默保持旧档位，下次换档才自愈）；`catalogWaitMs: 0` 仍可关闭等待。

## C. direct 引擎：多 Agent 消息形状兼容（修 Mistral 422）

- **消息级未知字段白名单**：只保留 Mistral 接受的字段（`role`/`content`/`name`/`prefix`/`tool_calls`/`tool_call_id` + thinking 搬运豁免），WorkBuddy 的 `startsNewUserRequest`、`cache_control`、消息级 `annotations` 等私货先删再转发——修 422 `extra_forbidden`。
- **角色与参数名**：`developer` → `system`；`max_completion_tokens` → `max_tokens`（仅当后者未定义时）。
- **回放 content parts 规整**：无 `type` 的 `{ text }`、`output_text`、`input_text` 块重写为 `{ type: 'text', text }`（顺带清 part 级 `annotations`/`logprobs`）；media / thinking / 未知块类型一律不动。
- **合规 body 零改写**：无需调整的请求体原值返回（byte-identity 保持）。覆盖边界为**消息级**——请求级未知字段（`store`/`user`/`service_tier` 等）不在本版范围。

## D. ACP 引擎：多 Agent 兼容（custom 工具 / tool 图片 / 中段 system）

- **custom 工具**：`type: 'custom'` 的工具（取 `tool.custom`）进工具目录，不再被静默丢弃；`parameters` 回落 `fn.parameters ?? fn.input_schema ?? fn.inputSchema`。
- **tool 图片**：`role: 'tool'` 消息里的图片进 prompt，并随工具结果回传给调用方，沿用既有图片数量/字节预算与 413 口径。
- **中段 system 消息**：只提取**开头连续**的 system/developer 作为系统提示，中段 system 留在消息流中按 `<system_update>` 渲染——修掉「客户端回放历史与 Vibe 侧对话记录错位」。**升级代价**：中段 system 客户端的会话指纹口径变化，升级后首个请求一次软重建（不丢单）；主流「开头连续 system」形态逐字节不变。
- **parked 会话 + 工具列表变更**：带结果续接但工具列表变更时，不再把结果原地交付给旧工具集的温会话，改为全新会话 + 全量重放（结果与图片随行）——对齐社区 0.1.11 的语义，覆盖 Magpie 网关工具搜索续接的真实场景。

## E. tool_choice 转发为指令块

- 请求里的 `tool_choice`（`none` / `required` / 指定工具）作为 `<magpie_tool_choice>` 指令块追加到提示词末尾，重放与增量两条路径都生效（计入 replay 预算，超限按既有 413 口径）。
- 诚实口径：这是 **prompt 级引导，不是协议强制**——模型可能不遵守；插件不据此改变错误语义、不引入重试；`required` 且工具列表为空时不产生自相矛盾的指令。

## F. 档位 variants：无 key 也广告 + 原生顺序

- 未登录（无 key）时模型列表同样按 THINKING 表广告档位 variants（只加不编）；宿主静态定义的 `provider.models` 分支不动。
- `variantsOf` 改为按档位**原生顺序原位映射**（`off` → `none` 不再挪到末尾），对齐社区 0.1.13 的修复（本仓同病，已核实逐字同构）。

## G. 文档与控制面 UA

- README 双语补明：`-31001 + data.reason: usage_limit` → 402 的映射**与能力位、引擎门控无关**，纯 `engine: "acp"` 客户端同样从 429 变 402。
- sign-in 控制面 UA 版本串对齐安装器所钉的 vibe 3.2.0（`mistral-client-python/Mistral-Vibe/3.2.0`；实测 3.2.0 的 UA 公式 `mistral-client-python/Mistral-Vibe/{__version__}`）；聊天请求仍不带 UA，红线不变。
- `docs/publish.md` 发版检查清单不再钉死测试条数；TOML `thinking_levels` 行缩进对齐（观感，输出不变）。

## 上游复核结论（W-13）

- 社区 mistral-vibe 0.1.11–0.1.14 与 vibe CLI 3.2.2/3.2.3 已逐项复核：0.1.11 的「变更工具列表续接」并入 D；0.1.13 的档位顺序并入 F；0.1.12（列出时主动拉账号目录）与本仓目录驱动口径不符，不跟进；0.1.14（迟到的第二个调用）在本仓 parked 语义下机制上不可达，不适用。
- vibe 3.2.3 新码：`-31012`/`-31013` 见 B；`-31010`/`-31011`（需同一 Vibe home 被占用，本仓每会话独立临时 home 不可达）与 `-31014`（按原样 500 透传）不动；mid-turn 401 文案变化属 Rust CLI 显示层，ACP wire 形态未变，`AUTH_HINTS` 判据不受影响。
- 安装器红线不变：仍钉 vibe-acp 3.2.0。

## 验证

- `npm test`：**315 / 315** 通过（v0.2.8 基线 285 + 本版新增 30，含 W-13 复核产出的回归），进程自行退出，全部本地 mock，零网络零配额。兼容门：既有 285 条语义逐条不变（W-1 仅计时重写、不减用例）。
- `npm pack --dry-run`：22 文件 / 110.8 kB（解包 349.8 kB），不含 `docs/`、`test/`、`fixtures/`、`scripts/`；`session-map.json` 为运行时产物不入包。
- W-1 的最终检验是本版 CI 9/9 **首跑**全绿（不靠 rerun）。
- 真机验证包（v0.2.8 遗留：3.2.x `session/load` 恢复语义、`usage_update._meta` 字段齐全性、3.1.5 能力位、换 effort 不换 PID、桥回收接回）留待用户授权后执行，单独成文档记录。

## 分发说明

仍走 GitHub 分发（`magpie plugin add github:zhuangzm/magpie-mistral-pool`），**不做 npm publish**。已装旧版升级：`magpie plugin update mistral-vibe`。

