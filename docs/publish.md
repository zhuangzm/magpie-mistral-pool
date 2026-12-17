# 发布与分发指南

维护者清单：从本机推到 GitHub、装进 Magpie，以及可选的 npm 与插件市场上架。全程只用你自己的账号，仓库里不放任何密钥。

## 0. 现状

| 项 | 值 |
| --- | --- |
| 代码仓库 | `D:\workspaceAI\magpie-mistral-pool`，分支 `main` |
| 远端 | <https://github.com/zhuangzm/magpie-mistral-pool>，**Public**，默认分支 `main`，topic `magpie-plugin` |
| npm 名 | `@solary/magpie-mistral-pool`，版本 `0.2.10`（**尚未发布，可选通道**；当前以 GitHub 分发） |
| Magpie 插件名 | `Mistral Vibe (honest)`；provider `mistral-vibe`（第二条入口 `mistral-vibe-api`） |
| 已就绪 | 中英双 README（`README.md` / `README.en.md`）、MIT LICENSE、`magpie.*` 元数据、CI（ubuntu/windows/macos × node 20/22/24）、`v0.1.0`–`v0.2.10` 的 tag 与 Release 已发（最新 `v0.2.10`） |
| 已验证 | `node --test` 348/348（进程自行退出，v0.2.10 基线 = v0.2.9 的 315 + 本版新增 33，全本地 mock）；`npm pack --dry-run` 22 文件 / 119.4 kB（解包 372.7 kB），不含 `docs/`、`test/`、`fixtures/`、`scripts/`、实验 JSON；CI 三平台 × node 20/22/24 共 9 个 job（`0.2.3` run `46657391888`；`0.2.6` run `47038664388`；`5cf939e` 的 `47040481546`、`v0.2.7` 的 `47043617748`、`v0.2.8` 的 `48054287830`（首跑为孤儿回收计时 flake、re-run 后转绿）、`v0.2.9` 的 run `49073690317` **首跑 9/9 全绿**；`v0.2.10` 的 run `49968700221`（首跑 8/9：`node 24 / macos-latest` 的 `ACP keeps a young unsettled turn and a busy bridge working` 计时断言 flake，re-run 后 9/9）、`8a4b5e3` 的 run `49970236986` **首跑 9/9 全绿**、`3bb1aa2` 的 run `49971814024` **首跑 9/9 全绿**；同类「孤儿回收计时断言」在 macOS runner 上已累计出现三次（`v0.2.8`、`v0.2.10` 的两处不同用例，以及 `20ee74d` 的 `ACP evicts an orphaned frozen turn under session pressure`），均为高负载调度间隙、非产品缺陷，`0.2.11` 统一加固） |
| 待完成 | Discover 收录（topic 已加，等 `tagged` cron 下一次跑到）、市场 `registry.json` 精编 entry（可选） |

## 1. 推到 GitHub（已完成）

仓库已上线：<https://github.com/zhuangzm/magpie-mistral-pool>，**Public**，默认分支 `main`，`HEAD` 与 `origin/main` 同步。命令留档如下，重建时照抄：

```powershell
cd D:\workspaceAI\magpie-mistral-pool
git remote add origin https://github.com/zhuangzm/magpie-mistral-pool.git
git branch -M main
git push -u origin main
```

首次推送由 Git Credential Manager 弹浏览器登录，token 已缓存，后续推送不再打扰。想显式走 token 就用 `git push https://<token>@github.com/zhuangzm/magpie-mistral-pool.git main`，但别把带 token 的 URL 留在 `git remote -v` 里。

git push/fetch 若需代理，以当前本机代理为准显式传 `-c http.proxy=... -c https.proxy=...`（2026-12-17 起为 `127.0.0.1:10090`；2026-12-08 前后短期用过 `7890`，历史文档中的旧端口仅作记录）。

**必须 Public**：Magpie 的 `github:owner/repo` spec 是匿名拉取的，私有仓库装不上。

验证现状（只读，安全）：

```powershell
git status --short --branch
git rev-parse HEAD; git rev-parse origin/main
```

两行 `rev-parse` 输出相同即本地与远端一致。CI 在 `b078464` / `4cbffe7` / `346b793` 三次全绿（3 平台 × node 20/22/24），仓库首页徽章为绿色。

## 2. 打 tag 与 Release（已完成）

tag `v0.1.0`（annotated）已指向 `346b793` 并推上远端，Release `v0.1.0` 已发布，正文取自 `docs/release-notes-v0.1.0.md`。**当前最新为 `v0.2.7`**；下列命令留作历史示例，重打时把版本号换成要发的那个：

```powershell
git tag -a v0.1.0 -m "0.1.0: honest direct engine + ACP engine"
git push origin v0.1.0
```


## 3. 装进 Magpie（最小路径，不依赖 npm）

```powershell
magpie plugin add github:zhuangzm/magpie-mistral-pool
magpie plugin login mistral-vibe
magpie plugin
```

本机 `magpie` 不在 PATH 上，可执行文件是 `D:\Program Files\magpie\magpie-windows-amd64.exe`；上面三条命令要么用全路径，要么先把该目录加进 PATH。

- 改代码时用本地目录：`magpie plugin add D:\workspaceAI\magpie-mistral-pool`，改完重载宿主生效。
- `engine` 默认 `auto`：优先 `$300` Vibe 池，用尽 / 缺 CLI 才回落 `$30` API 池；要消耗 Vibe 池需
  这台机器 PATH 里有 `vibe-acp`（`uv tool install --python 3.14 mistral-vibe`）。
- 设置选项用 `magpie plugin options <name> "{\"engine\":\"acp\"}"`，不要手改运行态文件。
- 同一份 spec 加载两条 entry 就是双入口（`mistral-vibe` / `mistral-vibe-api`），宿主按 providerId 隔离凭证与用量。
- 改完 `engine` / `providerId` 必须重载插件宿主或重启 Magpie，面板里可能还缓存着旧 provider 对象。

## 4. 发 npm（可选，未发布）

现状：`registry.npmjs.org` 上 `@solary/magpie-mistral-vibe` 与 `@solary/magpie-mistral-pool` 都是 404，说明 `@solary` 这个 scope 还没在官方 npm 上建起来（母仓库 `magpie-mistral-code` 一直靠 GitHub 分发）。所以这条路要先做账号侧的事：

1. `npm login --registry=https://registry.npmjs.org`（本机 `npm whoami` 目前是 `ENEEDAUTH`）；
2. 在 npmjs 建 scope：`npm org create solary`，或者把包名改成已有的 scope；
3. 发布时必须显式指定官方 registry —— 本机默认是 npmmirror 镜像，**镜像不能发布**：

```powershell
npm publish --registry=https://registry.npmjs.org --access public
```

发布之后 `magpie plugin add @solary/magpie-mistral-pool` 和 `magpie plugin add npm:@solary/magpie-mistral-pool` 都能用，README 里那三种装法才全部成立。

## 5. 上 Magpie 插件市场（Discover）

两条通道，**主路径不发 npm、不改任何 `registry.json`**。

### 5.1 主路径：GitHub topic 自动收录（推荐）

Discover 页读的是社区市场仓 `D:\workspaceAI\plugins` 的 `dist` 分支上的 `tagged.json`（桌面端经 `usemagpie.ai/api/plugins/tagged` 取）。该文件由 `.github/workflows/tagged.yml` 每 30 分钟（cron `7,37 * * * *`，也可手动 `workflow_dispatch`）跑 `node scripts/tagged.mjs` 生成：**搜 GitHub topic `magpie-plugin`**，逐个拉 raw `package.json` 判定能不能装。

上架因此只有两步：

1. 仓库 **Public** 且已推到 GitHub（第 1 步）；
2. 仓库首页 About 右侧齿轮 → Topics 加 **`magpie-plugin`**。

收录的四个硬条件本仓已逐条满足：

| 条件 | 脚本位置 | 本仓现状 |
| --- | --- | --- |
| raw `package.json` 可读，`name` 匹配 npm 包名正则 | `scripts/tagged.mjs:100` | `@solary/magpie-mistral-pool` ✅ |
| 能判出类型（provider 类无 `magpie.agent/page/hooks`） | `scripts/tagged-kind.mjs` 的 `kindOf` | 有 `main`、无 agent/page/hooks → provider ✅ |
| 声明的入口文件在仓库里真实存在 | `scripts/tagged-kind.mjs` 的 `entryOf` | `main: ./index.mjs` ✅ |
| 未归档、非 fork、owner 不是 `magpie-community` | `scripts/tagged.mjs:137` | ✅ |

收录后的装法就是第 3 步那条 `magpie plugin add github:zhuangzm/magpie-mistral-pool`。市场里既有先例都这么发：`packages/type4me/README.md` 明写「Until it is on npm, install it from GitHub」，`company-guard`、`agentcompass` 同样以 `github:owner/repo` 分发。

不想等 cron：去 `D:\workspaceAI\plugins` 的 Actions 对 `tagged` 点一次 **Run workflow**。

### 5.2 可选：`registry.json` 精编 entry（需 npm 先发版）

精编 entry 才会带 `providers` 和双语 `summary` 出现在市场条目位；该仓 `pr.yml` 会跑 `new-to-npm` 检查，因此依赖第 4 步，且只有 `@magpie-community/*` 有 `dist` 分支兜底。

发版后加一条 entry 提 PR：

```json
{ "package": "@solary/magpie-mistral-pool", "name": "Mistral Vibe (Pool)", "providers": ["mistral-vibe", "mistral-vibe-api"], "community": true,
  "summary": {
    "en": "Mistral Vibe key with two engines: the official vibe-acp bridge billed to the monthly Vibe pool, or an honest Chat Completions provider billed to the API credits. Vibe-surface models and dual-pool usage; no fingerprint spoofing.",
    "zh": "Mistral Vibe key 的两种引擎：官方 vibe-acp 桥接消耗套餐月度 Vibe 额度，或诚实直连按 API 额度计费。只暴露 Vibe surface 模型，双池用量展示，不伪造客户端指纹。"
  } }
```

注意三条评审规则：

- 市场按「通道」判重，`mistral-vibe` 与 `magpie-mistral-code` 的 `mistral-vibe-code` 同属 Mistral 通道（当前 `registry.json` 里还没有任何 mistral 条目，属于首次上架）。所以 PR 描述、包 README、registry `summary` 三处都要写清差异：本插件多一条官方 ACP 路径、可切 `$300` 池、直连不做指纹伪装。
- 市场按 npm 包名安装，所以这一步依赖第 4 步先发版；只有 `@magpie-community/*` 的包才有 `dist` 分支兜底，外部 scope 没有。
- `bun scripts/check.mjs <name>` 只对放在该仓 `packages/` 下的包生效，外部仓库靠自己的 CI 加一次真机 `plugin add` 验证即可。

## 6. 发版前检查清单

- `node --test` 全量通过（条数随版本增长，不要在此钉死数字；全部打本地 mock，不耗额度）。
- `npm pack --dry-run` 的 22 个文件里没有 `docs/`、`test/`、`fixtures/`、`scripts/`、`billing-probe-*.json`、`1201-billing*.json`、`.tmp-shot*.png`。
- `git status` 干净；`git log -p` 里没有密钥、`VIBE_HOME` 缓存。
- 两个 README 互链有效，徽章 URL 与 `repository` / `homepage` / `bugs` 都指向真实地址。
- `package.json` 的 `version` 与 tag 一致。
- 2026-12-01 账期重置与归因实测已完成：`mistral-vibe-api`（`engine: direct`）可按需恢复进路由组（仅消耗 `$30` 池）。

