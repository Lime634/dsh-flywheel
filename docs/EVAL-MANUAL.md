# Flywheel 手动验收清单（WP6 / T9.4 / G6）

> 适用：`@local/dsh-flywheel` 0.2.0 + DSH Web（profile `web`，http://127.0.0.1:3080）。
> 出口门：**14/14 通过 = G6**。每条都要在「结果」列写 `通过` 或 `不通过 + 一句话证据`。
> 本表是**人工**验收（真实渲染、点击、持久化）。无头静态检查见 `node test/run.mjs wp6 --no-color`，
> 数据契约见 `docs/panel-data.md`。**全部 14 项都不调用模型**（面板只读本地文件；检索/动作都走本地 SQLite 与 Host 命令）。

## 0. 前置（3 分钟）

1. **插件在 profile 里**：`~/.dsh/profiles/web/cordis.patch.yml` 有 `id: flywheel` 条目；
   `grep -n dsh-flywheel ~/.dsh/profiles/web/package.json` 有 `link:` 依赖（T0.5 已完成）。
   Host 侧面板投影与 `/flywheel set` 已接线（`plugin/index.js::refreshPanel` / `handlers.set`）。
   **profile 改过之后必须重启一次 `dsh-web.service`**：服务只在启动时枚举客户端插件，否则右栏根本不会出现
   「记忆飞轮」卡片（DevTools 里 `performance` 搜不到 `@local/dsh-flywheel/client.js`，该 URL 直接请求是 404）。
2. **客户端 bundle 已装载**（改过 `plugin/client.js` 才需要）：按 `docs/panel-data.md` §7 的 4 步重载
   （`pnpm run dev:web` 热更新，或 `systemctl --user restart dsh-web.service` + 刷新页面）。
   **已知限制**：这一步自动化跑不到——测试进程不能重启正在服务当前会话的 `dsh-web`。
3. **造投影数据（零模型）**：打开一个工作区，聊 2–3 轮（或先跑 `node test/run.mjs m0 m1` 造测试库），然后
   - `/flywheel panel` → 刷新 `<workspace>/.dsh-flywheel/panel.json`（只写快照，不负责打开 tab）
   - `/flywheel recall 编译` → 生成/刷新 `<workspace>/.dsh-flywheel/last-recall.json` 并自动打开面板
   - `ls .dsh-flywheel/` 看到 `panel.json`、`last-recall.json`（做过第 6 项后还有 `settings.json`）
4. 隐私文档（第 10 项）：Host 投影的路径是相对**会话工作区**的 `docs/privacy.md`。
   先在工作区根执行 `mkdir -p docs && cp dsh-workspace/flywheel/docs/privacy.md docs/`，
   否则第 10 项只会看到内联说明 + 路径提示（这是设计好的降级，不算失败，但「打开链接」没被验到）。
5. **v2 投影（第 11–14 项）**：`panel.json` 必须是 `"version": 2`，含 `brief` / `dataset` / `items` 三个对象
   （Host 侧 `refreshPanel` 写；T9.4 已实现）。条目动作要求 Host 实现
   `/flywheel forget <id>`、`/flywheel restore <id>`、`/flywheel edit <id> <text>`，且会话里
   `ctx.remote.commands` 通道可用（设置开关能用即说明可用）。
   若 Host 还没投影 v2，可先手工往 `panel.json` 补 `brief`/`dataset`/`items`（或从
   `test/ui.mjs` 的 `PANEL_V2_FIXTURE` 抄一份），再点面板「刷新」。

## 1. 验收表（14 项）

| # | 验收项 | 步骤 | 预期 | 模型调用 | 结果 |
|---:|---|---|---|:--:|---|
| 1 | 面板打开 | 右侧栏 → 指南里的「记忆飞轮」卡片；或收起面板后在聊天输入 `/flywheel recall 编译`（10 秒内自动打开）。 | 右栏出现 tab「记忆飞轮 / Flywheel」，顶部 7 个视图 chip：概览 / 交接包 / 训练集 / 画像 / 检索 / 最近召回 / 设置；概览显示 `数据库大小 / 事实 / 话语 / 画像 token / 采集状态 / 生成时间`，无报错、无白屏。 | 否 | |
| 2 | 搜索（本地过滤） | 切到「检索」，输入一条已知事实里的词（如 `uv` 或 `node:sqlite`）。 | 输入即时过滤：无需回车、无网络请求、不新增会话消息；结果卡显示正文 + trust 徽章 + `source_ref` + 日期，计数行显示 `命中 N 条`；清空输入恢复全部。 | 否 | |
| 3 | 详情 / 来源 | 点结果卡的「详情」。 | 卡片内展开：来源 `source_ref`、日期、分数（若有）、token、通道（若 Host 投影）、`原文片段`；若条目带 `source_path`，出现「打开原文」并能打开右侧资源页（带行号）；再点「收起」折叠。 | 否 | |
| 4 | 画像 5 槽 | 切到「画像」；若为空，先跑 `node test/run.mjs m1` 或用 `/flywheel recall` 触发一次画像编译后重开面板。 | 恰好 5 个槽：约束 / 目标 / 身份 / 技术栈 / 风格；每槽显示 `tokens / budget`（40/30/30/50/50）与进度条，顶部显示 `画像版本` 和 `合计 token n / 200`；空画像显示空态文案而不是空白。 | 否 | |
| 5 | 注入预算显示 | 对照「概览」的「画像 token」与「画像」的合计；看任一接近/超过预算的槽。 | 概览与画像的 token 数字一致且分母为 200（A6 硬上限）；某槽用量 ≥ 预算时进度条变为 warn 色；不出现超过 200 的常驻画像。 | 否 | |
| 6 | 设置开关持久化 | 「设置」→ 关掉「工具召回」；然后点「刷新」、切走再切回、关掉 tab 再打开（或重启后重开）。 | 开关立即变「关」并显示「已保存」；重读后面板仍是「关」；`<workspace>/.dsh-flywheel/settings.json` 中 `recall.tool.enabled=false`（DB `meta` 里 `settings.recall.tool.enabled=false`）；会话里出现一条 `/flywheel set recall.tool.enabled false` 命令记录（零模型）；重启 DSH 后仍为关。再打开恢复 `true`。 | 否 | |
| 7 | `/flywheel recall` 打开面板 | 先收起右侧栏，然后在聊天输入 `/flywheel recall 编译报错`（10 秒内观察；超过 10 秒不会再自动打开）。 | 面板自动打开、切到「检索」并回填查询「编译报错」；有命中时结果卡显示 score / tokens，「最近召回」显示 query / at / latency；无命中时进入第 8 项的空态；会话里有一条 recall 命令记录。 | 否 | |
| 8 | 查询无结果状态 | 「检索」里输入不存在的词，如 `zzzz-不存在-9f3a`。 | 显示空态文案（可换词或先用 `/flywheel recall`），计数 `命中 0 条`，搜索框保留输入；不报错、不白屏、不触发 Host/模型调用。 | 否 | |
| 9 | DB 暂停状态显示 | 让 Host 投影 `paused:true`：临时把 `<workspace>/.dsh-flywheel/panel.json` 的 `db.paused` 改成 `true`、`db.paused_reason` 改成「7 天均值 >300 token/轮」，点面板「刷新」（或先 `/flywheel panel` 重写快照后刷新；真实降级逻辑也会写这两个 meta）。 | 概览顶部出现 warn 色暂停横幅，标题「已暂停」并显示原因；`采集状态` 一行显示「已暂停」；把 `paused` 改回 `false` 刷新后横幅消失。 | 否 | |
| 10 | 隐私说明链接 | 「设置」→ 底部「隐私说明」。前置第 4 步已把 `docs/privacy.md` 放进工作区；点「打开 docs/privacy.md」。 | 内联文案包含「不联网 / 不上传 / 不调用模型」与删除级联说明；路径可解析时「打开 docs/privacy.md」打开右侧资源页；路径不可解析时只显示提示与路径、**不出现点了没反应的死链**。 | 否 | |
| 11 | Brief 视图 | 先运行 `/flywheel brief`（或由 Host 投影 v2 的 `brief`），右栏切到「交接包」。空态：把 `panel.json.brief.markdown` 清空后刷新。 | 头部显示 `hash` 前 12 位、`token` 数、章节数与生成时间，并提示 `/flywheel brief`；正文按 Markdown 原文换行渲染（`white-space: pre-wrap`，不渲染 HTML）；内容只含 authored 事实、不含 observed；≤2000 token；空态显示「运行 /flywheel brief」提示而不是空白。 | 否 | |
| 12 | Dataset origin 统计 | 切到「训练集」，对照 `<workspace>/.dsh-flywheel/panel.json` 的 `dataset` 与 `items`。 | 显示总量 `rows`、authored vs observed 两个数与占比（如 2 / 66 = 2.9%）、train/val；authored 与 observed 各有 origin 徽章，说明文字写明「Brief 只取 authored，Dataset 两者都收」；items 列表逐条显示 origin 徽章与 active/retracted 状态。 | 否 | |
| 13 | 忘记 / 恢复 | 在「训练集」items 里挑一条 active：点「忘记」→ 出现「确认忘记？」→ 再点它才执行；确认 `panel.json` 里该条 `status` 变 `retracted`、列表刷新；再点「恢复」→ 出现「确认恢复？」→ 执行后回到 active。中途点「取消」不应执行。 | 两段确认：第一次点击只出现「确认忘记？/确认恢复？」与「取消」，第二次点击才发命令；执行后面板自动 `load()` 重读；失败时显示错误文案（命令通道不可用/命令错误），不静默。命令记录精确为 `/flywheel forget f_x` / `/flywheel restore f_x`。 | 否 | |
| 14 | 编辑 + 确认 | 点某条的「编辑」→ textarea 预填原文 → 改成新文本 → 点「保存」→ 出现「确认保存？」→ 再点执行；观察会话命令记录 `/flywheel edit f_x 新文本` 与面板刷新。清空文本点「保存」应提示不能为空且不发命令。 | textarea 预填当前文本；命令串精确 `/flywheel edit <id> <text>`；两段确认可取消；成功后列表显示新文本（并重读投影）；失败显示错误文案；不会出现模型调用。 | 否 | |

## 2. 零模型可验证性说明

- **14/14 都不需要模型调用**：面板读取是 `workspaceFiles.readBytes`，检索过滤在浏览器内，
  `/flywheel recall` 走本地 SQLite（`recall.search`），设置与条目动作走 Host 命令处理器——
  没有任何一步调用 LLM。
- **哪些能自动验证、哪些只能人工**：

| 项 | 无头自动覆盖（`node test/run.mjs wp6`） | 必须人工 |
|---|---|---|
| 1 面板打开 | 单一右栏 tab 注册、guide 卡片、tab id/kind、inject 白名单、7 视图 | ✅ 真实渲染 |
| 2 搜索 | `filterItems` 多词 AND、`searchModel` 分支、空查询 | ✅ 交互与计数显示 |
| 3 详情/来源 | `normalizeItem` 的 score/tokens/channels/snippet/source_path 归一化 | ✅ 展开与「打开原文」 |
| 4 画像 5 槽 | `normalizePanel.profile.slots`（含缺 `budget` 的默认值、空槽丢弃） | ✅ 布局与进度条 |
| 5 预算显示 | `profile.max_tokens` 缺省 200；slot budget 契约 | ✅ 数字一致性 |
| 6 设置持久化 | `settingLine` 精确命令、`applySetting` 命令通道路径、`settings.json` 重读优先 | ✅ 真实 host 落盘及刷新 |
| 7 `/flywheel recall` 开面板 | `command/executed` 监听、`ui` 兼容、10 s 新鲜度、`openTabIn` 参数 | ✅ 真实命令链路 |
| 8 无结果 | `searchModel` 返回空 → 空态文案 | ✅ 渲染 |
| 9 暂停状态 | `db.paused/paused_reason` 归一化 | ✅ 真实投影 |
| 10 隐私链接 | `privacy.path` 契约、`stat` 探测、`fileAddress` | ✅ 资源页打开 |
| 11 Brief 视图 | `normalizeBrief` 缺省容错、`briefHashShort` 前 12 位、`briefPresent` 空态、`whiteSpace: pre-wrap` 渲染 | ✅ 真实渲染与 `/flywheel brief` |
| 12 Dataset 统计 | `normalizeDataset` 缺省/占比推导、`formatRatio`、origin/status 归一化 | ✅ 渲染与数字对照 |
| 13 忘记/恢复 | `actionCommand` 精确命令、`applyItemAction` 命令通道与错误码、确认状态机（两段/取消） | ✅ 真实执行与刷新 |
| 14 编辑 | `actionCommand('edit', …)` 精确串、空白校验、`beginConfirm('edit')` → `confirmSave`、失败文案 | ✅ textarea 与刷新 |

- 静态检查不能替代「真实渲染/点击/持久化」；反之人工清单也不能替代契约字段与命令行的自动化核对。两者都过才算 G6。

## 3. 记录与判定

- 执行人：__________　日期：__________　DSH 版本：__________　profile：`web`
- 结果汇总：`通过 __ / 14`；**14/14 才可勾 G6**。
- 失败时记录：第几项 + 控制台第一个错误 + 对应文件（`panel.json` / `last-recall.json` / `settings.json`）片段。

## 4. 失败排查（按症状）

| 症状 | 先查 |
|---|---|
| 右栏没有「记忆飞轮」卡片 | `plugin/client.js` 是否随服务重启装载；服务日志有无 `@local/dsh-flywheel` 装载错误；浏览器控制台 `__ModuleLoader__` 是否含该 id |
| 面板一直空态 | `<workspace>/.dsh-flywheel/panel.json` 是否存在（`/flywheel panel` 刷新）；Host 投影是否用了 `workingDirectory.get(session)` 的 cwd；路径是否固定 `.dsh-flywheel`（非默认 `config.root` 客户端不感知） |
| 隐私按钮不出现 | 工作区根是否有 `docs/privacy.md`（Host 写的是相对路径）；这是设计好的降级，不是错误 |
| 搜索没反应 | 输入的是否为 `panel.recent` 里的词；`recent` 是否为空；`searchModel` 是否因 `last_recall.query` 相同而走了 recall 分支（显示 Host 命中） |
| `/flywheel recall` 不自动开面板 | `last-recall.json.at` 是否在 10 s 内（epoch ms）；`ui` 是否被写成 `"none"`；`command/executed` 的 `name` 是否 `flywheel`；`result.kind` 是否 `success` |
| 设置开关保存失败 | Host 是否实现 `/flywheel set`；`ctx.remote.commands` 是否挂载；错误文案会直接显示在设置页 |
| 暂停横幅不出现 | `db.paused` 是否真的是布尔 `true`；`paused_reason` 是否为空串（空串显示 `—`） |
| Brief 视图空态 | `panel.json` 是否 `"version": 2` 且 `brief.markdown`/`brief.sections` 非空；Host 是否实现了 `/flywheel brief` 与 v2 投影 |
| Dataset 数字不对 | `dataset.by_origin`/`authored_ratio`/`train`/`val` 是否由 Host v2 写入；`items[]` 是否带 `origin`/`status`；缺 `authored_ratio` 时客户端按 `by_origin` 推导 |
| 忘记/恢复没反应 | 是否点了第二次（两段确认）；Host 是否实现 `/flywheel forget`、`/flywheel restore`；`ctx.remote.commands` 是否可用；错误文案显示在条目下方 |
| 编辑保存失败 | 文本是否为空（空文本会被拦下并提示，不发命令）；命令串是否 `/flywheel edit <id> <text>`；`runAction` 注入是否随客户端 bundle 重载 |
