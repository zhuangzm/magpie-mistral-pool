# Magpie Mistral Pool v0.2.8

本版对齐社区插件的会话与档位能力（v0.2.6 已分析、v0.2.8 计划逐项落地）：**推理档位（reasoning effort）透传、档位/工具就地切换、桥回收后接回温热会话、模型目录就绪等待、按模型区分「无权使用」与「池耗尽」**。协议仍是 ACP + Chat Completions 双面，不动计费归属与诚实身份。

## A. 推理档位：variants 广告与 `x-magpie-effort` 头

- 模型列表现在为带推理能力的模型广告档位 variants（`…-low` / `…-high` 等，社区同款形状：非 off 档位各一项，`off` 时补 `none`）；无桥时用内置档位表，有桥时优先用实时收割的 `configOptions` 档位，会话中途的 `config_option_update` 也会刷新。
- 请求头 `x-magpie-effort` 优先于 body 里的 `reasoning_effort` / `reasoning.effort`；两处都没有时不发档位，行为与旧版一致。

## B. 档位与工具就地切换，不再整段重放

- **只换档位**：经 `set_config_option('thinking', …)` 在温热子进程上原地生效，PID 不变，不丢前缀缓存。
- **换工具集**：`session/close` + `session/new` 复用同一子进程，按需整段重放（旧版行为）。
- **两者同时变**：close+new 一次后补发一次 `set_config_option`，新档位确定生效（审查补的回归锁）。
- **先就地改过档位、再换工具集**：换会话继承的是 spawn 期档位，补发与否以 spawn 期档位（`conv.spawnEffort`）为基线判断，不会被此前就地调过的档位骗过而静默丢档（发版前审查修复，附回归测试）。
- 无会话能力位的旧版 CLI（3.1.5 及更早）自动回落 v0.2.7 的重建路径，行为不变。

## C. 桥回收后接回持久会话（session/load）

- 会话映射（conversationKey → sessionId + 转写指纹）按 key 落盘在插件自己的 Vibe 目录，写入走单写者队列（并发会话结算不丢条目）；桥因空闲 TTL / LRU / 401 回收后，下一个请求优先 `session/load` 接回，而不是整段冷重放——保留服务端提示缓存。
- 接回时以服务端回放的**最后一次累计 usage** 播种基线，首轮按增量上报，不会把整段历史当成本轮 token（对 3.2.x `_meta` 形态实测后修正的口径）。
- 转写指纹不匹配、`SessionNotFoundError`（-32602 + `data.session_id`）时自动丢弃条目并重建，与旧行为一致。
- **接回后补发一次档位**：持久会话可能仍带着落盘时的旧档位，接回成功后幂等补发一次 `set_config_option('thinking', …)` 对齐本轮请求的 effort；补发失败不丢会话，仅保留旧档位直到下次换档（发版前审查补的对称修复，附回归测试）。

## D. 模型目录就绪等待

- 打开新子进程后，能力位允许时先等实时 `model-catalog` 就绪（上限窗口），收割到新目录再服务；收割不到仍回落静态表，不阻塞启动。
- `catalogWaitMs` 配 `0` 表示不等待（负数或非法值回落默认 15 s），中英 README 选项表已同步。

## E. 「该模型无权使用」与「池耗尽」分流（行为变化，明示）

- **背景**：mistral-vibe 3.2.x 把账户级额度耗尽与单模型计费拒绝都报成 `-31001 + reason:'usage_limit'`，此前一律被映射成 429 原样透传——`auto` 引擎下「Vibe 池真耗尽」既不冷却也不回落，与设计意图相悖。
- **新行为 1（池耗尽回落恢复）**：`-31001 + reason:'usage_limit'` 现在映射为 402（`USAGE_LIMIT`），走既有「冷却 5 min → 后台计费核对延长 → 回落 $30 API 池」。**真·限流**（不带 reason 的 -31001）维持 429 原样返回、不回落——v0.1.12 的语义由这条保留。3.1.5 若不带 reason，行为与 v0.2.7 逐字节一致（安全阀）。
- **新行为 2（MODEL_DENIED typed 403）**：当本地计费快照确认 Vibe 池**未**耗尽、而该 `-31001` 仍带着 model 拒绝时，判定为「该账号无权使用此模型」：返回 typed **403 / `MODEL_DENIED`**（含切换模型指引），按模型冷却 30 min，**不回落 $30 API 池**、不杀温热子进程；冷却期内同模型直接 403，不再拉起子进程。计费快照过期/不可得时保守按「池耗尽」处理（宁可多回落一次，不误判无权）。
- **用量卡口径修正**：`direct` 条目的用量卡现在如实计 **Platform API credits**（12-01 后 direct 实际扣的就是这本账），`acp` 条目计 **Monthly Vibe**；`auto` 维持「下轮实际会扣哪本」的动态口径不变。

## F. 文档维护

- 历史计划文档中写死的本机代理端口 `10090` 补注记（2026-12-08 起本机为 `7890`），`docs/publish.md` 增加「以当前本机代理为准」的维护备注。不动任何默认值（默认仍读环境变量）。

## 验证

- `npm test`：**285 / 285** 通过（基线 250 + 本版新增 35，含发版前审查修复的三条回归），进程自行退出，本地 mock 零网络零配额。兼容门：能力位全关且既有 -31001 fixture 不携带 `data.reason` 时，v0.2.7 的行为逐条不变（W-5 仅以 `data.reason` 出现为门）。
- `npm pack --dry-run`：22 文件 / 107.5 kB（解包 340.1 kB），不含 `docs/`、`test/`、`fixtures/`、`scripts/`；`session-map.json` 为运行时产物不入包。
- 真机验证（3.2.x）：换 effort 不换 PID、桥回收后 `session/load` 接回、`-31001` 按计费快照分流——计划列为发版前可选项，未在本轮实测，落地后按既有流程补记。

## 分发说明

仍走 GitHub 分发（`magpie plugin add github:zhuangzm/magpie-mistral-pool`），**不做 npm publish**。已装旧版升级：`magpie plugin update mistral-vibe`。
