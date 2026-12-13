# 真机验证记录（W-5 验证包，2026-12-13）

基线：v0.2.9（a7c40fc），vibe-acp **3.2.0**（本机 `vibe-acp --version` 实测），代理 `127.0.0.1:7890`。
方式：`probe-w5.mjs`（gitignored，不入仓），运行时读取 Magpie `plugin-auth.json` 的 `mistral-vibe` key（key 不入仓、不打印），
直接驱动 `AcpBridge.fetch`（纯 ACP 路径，消耗 Vibe 额度），对 `mistral-medium-latest` 发三轮真实流式请求。

## 结果总览

6 项中 4 项实测通过，2 项如实记录为未能实测 / 未能触发。

| # | 验证项 | 结果 |
| --- | --- | --- |
| 1 | `usage_update._meta` 字段齐全性 | ✅ 通过 |
| 2 | session/load 的 thinking 恢复语义 | ✅ 记录事实（见下） |
| 3 | 3.1.5 能力位 | — 未能实测（本机只有 3.2.0） |
| 4 | 换 effort 不换 PID | ✅ 通过 |
| 5 | 桥回收后 session/load 接回 | ✅ 通过 |
| 6 | -31001 + `data.reason` 分流 | — 未能主动触发（机会性项） |

## 逐项记录

### 1. `usage_update._meta` 字段齐全性 — 通过

Debug 日志出现 `resumed persisted Vibe session b48f7d72f5c0 via session/load`，无 `reported no cumulative usage`。
最强证据是基线播种的算术自洽：

| 轮次 | prompt | completion | cached |
| --- | --- | --- | --- |
| T1（桥 A，effort high） | 4867 | 85 | 256 |
| T2（桥 B 接回后） | 4968（**纯增量**） | 35 | 4736 |
| T3（effort off） | 5019 | 2 | 4608 |

T2 完成后会话累计为 `{inputTokens: 9835 = 4867+4968, outputTokens: 120 = 85+35, cachedReadTokens: 4992 = 256+4736, steps: 2}` ——
load 回放的最后一次累计 `_meta` 正确播种了基线，T2 只按自己的增量计费。若 `_meta` 缺失（回落 fresh session 的路径），
T2 会把整段被载入的历史（约 9835）计成自己一轮的 prompt。

### 2. session/load 的 thinking 恢复语义 — 记录事实

恢复语义本身从插件侧不可观测（这正是 c46cef1 无条件幂等补发的设计前提）。实测：

- T2 接回时请求档位 high，load 成功路径的 retune（`#setEffort`）静默成功（无 `retune skipped` / `session gone` 日志）；
- T3 以 effort=off 在同一子进程上就地切换成功（见第 4 项），回答正常。

两种可能的恢复语义（恢复落盘档位 vs 恢复子进程 spawn 期缺省档）下行为均正确，与 fixture 的悲观建模一致。

### 3. 3.1.5 能力位 — 未能实测

本机只有 vibe-acp 3.2.0。顺带记录 3.2.0 真机 capabilities（与计划期对 3.2.1 源码的分析基本一致，仅 sessionCapabilities 无 `delete`）：

```json
{
  "loadSession": true,
  "promptCapabilities": { "image": true, "audio": false, "embeddedContext": true },
  "mcpCapabilities": { "http": true, "sse": false },
  "sessionCapabilities": { "list": {}, "fork": {}, "close": {} }
}
```

### 4. 换 effort 不换 PID — 通过

T3（effort high → off）：`pidBefore === pidAfter = 20632`，`set_config_option` 后子进程存活，
回答正常（"three"，completion 2 tokens）。off 档位下回答极简（2 tokens）符合该档位预期。

### 5. 桥回收后 session/load 接回 — 通过

桥 A `dispose()` 后 `session-map.json` 落盘条目 `s:w5-real:plain`（sessionId `d1344cd2-…`、digests 1 条）；
新桥 B 通过 session/load 以**同一 sessionId** 接回，knownDigests / fingerprint 保留。

附带证据：T2 的 `cached_tokens` 为 **4736 / 4968** —— 接回后服务端前缀缓存仍然命中，
说明 session/load 不只是省掉软重放，还保住了跨桥回收的 prompt cache。

### 6. -31001 + `data.reason` 分流 — 未能触发

机会性验证项，真机三轮均 200，未出现该错误形态。分类逻辑（W-5 改造）已由 fixture 回归测试覆盖。

## 结论

W-5 的四项可主动验证项全部通过；v0.2.8 的 session/load、基线播种、effort 补发与就地切换
在真机 3.2.0 上工作正常，且接回路径保住了服务端前缀缓存。剩余两项按口径如实记录为未能实测 / 未能触发。
