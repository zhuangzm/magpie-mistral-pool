# Magpie Mistral Pool v0.2.10

本版是兼容性版本：让「列表里列出的模型」等于「这台机器的 CLI 真正跑得动的模型」，补上 CLI 版本下限，并让冷重放预算随模型窗口缩放。协议面、计费口径、诚实身份、安装器（仍钉 vibe-acp 3.2.0）均不变；进程池（W-1）按计划顺延到 0.2.11。

## A. CLI 版本下限：跳过过旧的隐式副本（W-6）

- 隐式候选（`PATH` 上、`uv tool` 默认位置）低于 **3.2.0** 时跳过并打一条 warn，插件继续找下一个候选；`options.vibeAcpPath` / `VIBE_ACP_CMD` 指定的是**显式选择**，不会被替换，只 warn 一次。
- 机器上**唯一**副本就是旧版时仍然启动它——降级可用，而不是把 ACP 整个丢掉；旧副本的模型目录可能过期，模型会回 `Unknown model`，日志里能对上那条 warn。
- 版本探测按解析后的路径缓存（首探一次性，实测约 1.3 s）；用户点「安装」后清空缓存，新装的副本立刻可用。`auth.cli.installed` 与 `auth.cli.manual` 文案同步到「3.2.0 或更新」。
- **行为变化**：以前会静默使用 <3.2.0 的隐式副本，现在它被跳过（除非是唯一副本）。

## B. 模型列表按 CLI 实际提供的目录收窄（W-7）

- 子进程在 `session/new` 与随后的 `config_option_update` 里广告的模型列表会被采集，与**采集时刻的目录签名**一起按 key 落盘到 `<sessionsDir>/<keyId16>/offered-models.json`；列表时刻只保留这份快照覆盖的模型——Free/Pro 账号不会再看到「选中就 `Unknown model`」的退役 Medium 别名。
- 收窄有三道门，缺一不动：引擎条件选中了这份 ACP 列表（`direct` 与纯 API key 不走）、落盘签名等于当前列表刚算出的签名（空签名不算证明）、当前列表本身不是回落列表（两张回落列表的 id 相同，拿它对比只是在自说自话）。
- CLI 专用别名按语义跟随：`mistral-vibe-cli-fast` 指向 Small，恒留；`mistral-vibe-cli-latest` / `mistral-vibe-cli-with-tools` 随 Medium 进出。重建列表时保留 `magpie.fellBack` 非枚举标记。
- 不带 `model` 的请求改成三级兜底：**offered 里的当前模型 → offered 里的第一个 → 内置默认**。此前硬编码 `mistral-medium-latest`，对 Free/Pro 正是第一条消息就失败的那个模型；快照在桥回收后仍然生效。
- `-32602` 现在分两种：带 `data.session_id` 的是会话消失，仍走接回/重建路径；消息形如 `unknown model` 的是调用方的模型不存在，返回 typed **400 / `MODEL_UNAVAILABLE`**（带上游 data），不再笼统 500。
- **行为变化**：模型列表可能变短，`mistral-vibe-cli-latest` 在 Free/Pro 上可能不再出现；这是把「列了也跑不了」改成「不列」。

## C. 冷重放预算随模型窗口缩放（W-2）

- `maxReplayBytes` 默认不再是固定 4 MiB，而是按会话模型计算 `min(8 MiB, max(4 MiB, 窗口上下文 * 4))`：两档已知窗口（262K / 1M）**逐字节仍是 4 MiB**，只有更宽的窗口才线性放大、最多 8 MiB。
- 显式 `maxReplayBytes` 仍然优先，但**封顶 12 MiB**（此前可设任意大；这是 W-2 自身唯一的行为变化，本版另外两条用户可见变化见 A、B 两节的「行为变化」行）。显式 `maxTotalBytes` 原样优先、不随窗口缩放；未显式设置时按 `maxReplayBytes + maxImageBytes + 64 KiB` 派生。`maxImageBytes` 与窗口无关，保持共享。
- 落点不重复解析模型：`#open` 直接复用 `prepareVibeHome` 已经解析出的 spec。413 的语义与错误码不变。

## D. 文档

- 中英 README 同步：CLI 需要 3.2.0+、隐式与显式副本的区别；模型收窄的三道门、别名规则与默认模型来源；重放预算公式与 12 MiB 封顶。
- `docs/publish.md` 更新版本与基线行（发版检查清单依旧不钉测试条数）。

## 上游复核（W-4）

- 社区 `plugins` 已到 **0.1.17**（`c093b02e`）：新增 `d18eb18a` 只改 `packages/mistral-vibe/anthropic.mjs` 的 `toolsDoc` 文案与单测，本插件没有 anthropic 面，不适用。
- vibe CLI 仍 3.2.4；`vibe/acp` 协议面自 3.2.1 起无变化。ShenGE / middleware / 2991 / dhls201 / pi / code 六仓本轮无新提交。
- 安装器红线不变：仍钉 vibe-acp 3.2.0。

## 不改清单

- **请求路径永不自装**（方案 B）：无任何副本时仍是 `CLI_NOT_FOUND/500` + manual 引导，不会在用户发消息时下载 256 MiB；`autoInstallCli` 只作 0.2.11 候选，非承诺。
- 进程池（W-1）顺延 0.2.11：本版不含池代码，`npm pack` 仍是 22 文件。
- 协议面、`clientInfo`、MCP 端口与鉴权、归属块、聊天 UA 指纹全不动；安装器版本、五平台 SHA-256、256 MiB 上限不动。

## 验证

- `node --test`：**348 / 348** 通过（v0.2.9 基线 315 + 本版新增 33 = W-6 10 + W-7 15 + W-2 8），进程自行退出，全部本地 mock，零网络零配额。兼容门：既有 315 条语义逐条不变。
- `npm pack --dry-run`：22 文件 / 119.4 kB（解包 372.7 kB），不含 `docs/`、`test/`、`fixtures/`、`scripts/`。
- 与计划的两处如实偏差：① 显式 `maxTotalBytes` 保留「用户设了就照办」，不随窗口派生（配置优先）；② 未给 fixture 新增 2M 窗口模型，8 MiB 上限由纯函数用例 + 1M 集成 413 覆盖。
- **未验证**：vibe 3.2.4 实跑、`-31012` 真机报文是否带 `data.model`、旧 CLI 3.1.2 的现场行为、2991 池真机、Bun 下的新路径、真实 Free/Pro 账号下 `mistral-vibe-cli-latest` 是否确实被收窄。

## 分发说明

仍走 GitHub 分发（`magpie plugin add github:zhuangzm/magpie-mistral-pool`），**不做 npm publish**。已装旧版升级：`magpie plugin update mistral-vibe`。
