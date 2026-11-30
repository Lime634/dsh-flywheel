# Flywheel 面板数据契约（Host ↔ Client）

> 适用：`@local/dsh-flywheel` 0.1.x，DSH Web client（右栏 tab `记忆飞轮 / Flywheel`）。
> 读者：改 `plugin/client.js` 的人、维护 Host 投影的人、执行 `eval/MANUAL.md` 的人。
> 相关：`ARCHITECTURE.md` §4.1 / §10.1–§10.3 / §15，`WBS.md` WP6，`docs/privacy.md`。

## 0. 一句话

右栏面板**不调用模型、不发起检索**：它通过 `ctx.remote.workspaceFiles.readBytes(sessionId, path)`
读三个工作区文件，在浏览器内过滤渲染。`panel.json` v2（T9.4）把两种输出分成两个对象投影：
`brief`（只读 quality A/B 且 authored 的交接包）与 `dataset`（quality A/B、role user/tool 的
**eligible** 训练集投影——`rows` 不是导出行数），外加可操作的 `items[]`（带 quality/role）。
写路径只有两类，都交给 Host 命令执行器（`ctx.remote.commands.execute`），Host 落盘后客户端重读：

```
Host（plugin/index.js）
  ├─ refreshPanel(cwd)     写 <cwd>/.dsh-flywheel/panel.json       v2：概览/画像/recent + brief/dataset/items
  ├─ writeLastRecall(cwd)  写 <cwd>/.dsh-flywheel/last-recall.json 仅 /flywheel recall 之后
  └─ writeSettings(cwd)    写 <cwd>/.dsh-flywheel/settings.json    /flywheel set 之后（+ DB meta）
        ▲ readBytes / stat（只读，零模型）
Client（plugin/client.js 右栏 tab）
  ├─ 设置开关 → ctx.remote.commands.execute(sessionId, '/flywheel set …')      → Host 落盘 → 重读
  └─ 条目动作 → ctx.remote.commands.execute(sessionId, '/flywheel forget|restore|edit …') → 重读
```

Host 侧已实现（`plugin/index.js`：`writePanel`/`writeLastRecall`/`writeSettings`/
`refreshPanel`/`handlers.set`）；客户端已按本契约实现。二者之间**只有下面三个 JSON 文件**这一个接口。

## 1. 路径与数据目录（**重要，易错**）

| 文件 | 路径 | 谁写 | 何时写 |
|---|---|---|---|
| 面板快照 | `<session cwd>/.dsh-flywheel/panel.json` | Host `refreshPanel()` | `recall`/`note`/`set`/`panel` 之后，以及 `memory_recall` 工具之后（`status`/`doctor`/`help` 不写） |
| 最近召回 | `<session cwd>/.dsh-flywheel/last-recall.json` | Host `writeLastRecall()` | `/flywheel recall` 与 `memory_recall` 工具执行后；其他命令不重写，避免伪造成新召回 |
| 设置 | `<session cwd>/.dsh-flywheel/settings.json` | Host `writeSettings()` | `/flywheel set <key> <value>` 成功后 |

- **客户端只认固定的工作区相对路径 `.dsh-flywheel/…`**（`PANEL_DIR = '.dsh-flywheel'`）。
  `config.root` 非默认值时客户端不感知（client 拿不到 Host 配置）；改 root 需要同时改
  `plugin/client.js` 的 `DATA_PATH/RECALL_PATH/SETTINGS_PATH`，或后续在 Host 侧加自描述入口。
- **DB 与投影不同目录**：DB 由 `plugin/index.js::resolveDataDir` 解析到
  `$DSH_HOME/.dsh-flywheel/flywheel.db`（一个 DSH_HOME 一份库，ARCHITECTURE §1.3）；
  三个 JSON 是**每个会话工作区一份的派生投影**，由 `cwdOf(agent)`（`workingDirectory.get(session)`，
  回退 `process.cwd()`）解析 cwd 后写入，与 `dsh-stack/index.js` 的 `cwdOf` + `layout(cwd)` 同款。
  投影可随时删除重建，不是真相（A2）。
- 读取使用 `ctx.remote.workspaceFiles.readBytes(sessionId, path, {}, signal)`：
  `path` 相对会话工作区根；返回 `{ok:true,value:{data:Uint8Array}}`；
  `{ok:false,error:{code:"workspace-file/not-found"}}` 被当作**空状态**（不是错误）。
- 隐私文档用 `workspaceFiles.stat` 探测是否可解析；不可解析时客户端只展示内联说明，不给死链。

### 1.1 写入约定

- 当前 Host 用 `writeFileSync` 直写（小文件、单进程、写完才返回命令结果）；客户端对所有字段做缺省/类型容错，
  因此不需要跨文件事务。若未来要抵抗中途崩溃，可改为同目录 tmp + `rename`。
- 编码：UTF-8，无 BOM；顶层必须是 object（客户端对非 object 一律按空对象兜底，不抛错）。
- `panel.json.generated_at`、`settings.json.updated_at` 是 ISO-8601 UTC 字符串；
  **`last-recall.json.at` 是 epoch 毫秒数字**（客户端同时接受 ISO 字符串）。
- 体量很小：`panel.json` 的 `recent` 上限 20 条（Host SQL `LIMIT 20`），`last_recall.hits` ≤5 条，
  无原文全文。单文件远小于 256 KB。

## 2. `panel.json`（面板快照）

下例与当前 Host 输出一致（`plugin/index.js::refreshPanel`）；带 `?` 的是可选扩展，
客户端有默认值，缺失不报错。

```json
{
  "version": 2,
  "generated_at": "2026-11-30T14:40:00.000Z",
  "db": {
    "path": "/home/lime/.dsh/.dsh-flywheel/flywheel.db",
    "facts": 42,
    "utterances": 120,
    "size_bytes": 98304,
    "schema": 3,
    "paused": false,
    "paused_reason": ""
  },
  "profile": {
    "version": 7,
    "tokens": 168,
    "max_tokens": 200,
    "text": "constraints: …\ngoals: …\nidentity: …\nstack: …\nstyle: …",
    "slots": [
      { "slot": "constraints", "content": "不要写总结", "tokens": 18 },
      { "slot": "goals", "content": "完成 M5", "tokens": 12 },
      { "slot": "identity", "content": "中文用户", "tokens": 20 },
      { "slot": "stack", "content": "Node v26 / pnpm", "tokens": 30 },
      { "slot": "style", "content": "简洁，先给结论", "tokens": 28 }
    ]
  },
  "recent": [
    {
      "id": "f_9a1",
      "text": "用户偏好：Python 用 uv，不用 poetry",
      "trust": "T0",
      "source_kind": "user_assert",
      "source_ref": "sess_2f3:141",
      "valid_from": 1762934400000,
      "quality": "A",
      "role": "user"
    }
  ],
  "brief": {
    "hash": "0123456789abcdef0123456789abcdef",
    "tokens": 900,
    "generated_at": "2026-11-30T14:40:00.000Z",
    "sections": [
      { "title": "禁项", "lines": 1 },
      { "title": "名片", "lines": 2 },
      { "title": "操作手册", "lines": 3 },
      { "title": "项目状态", "lines": 2 },
      { "title": "来源与日期", "lines": 4 }
    ],
    "counts": {
      "authored": 5,
      "authored_ab": 2,
      "observed": 66,
      "excluded_observed": 66,
      "excluded_low_confidence": 0,
      "excluded_inactive": 0,
      "excluded_quality": 3,
      "by_quality": { "A": 1, "B": 1 }
    },
    "headings": 0,
    "markdown": "# 交接包 Brief（authored）\n\n## 禁项\n- 不要写总结（来源 f:notes.md#L1 · 2026-11-30）\n"
  },
  "dataset": {
    "candidates": 120,
    "rows": 68,
    "eligible": 68,
    "by_origin": { "authored": 2, "observed": 66 },
    "by_origin_all": { "authored": 2, "observed": 66 },
    "by_quality": { "A": 40, "B": 28, "C": 4, "D": 2 },
    "by_role": { "tool": 18, "user": 50 },
    "authored_ratio": 0.029,
    "low_quality_count": 6,
    "avg_len": 18.4,
    "heading_ratio": 0.029,
    "train": 53,
    "val": 15,
    "generated_at": "2026-11-30T14:40:00.000Z",
    "origin_note": "authored = 人写/审校（Brief 源）；observed = 会话自动提取。三态：Brief 只取 quality A/B 且 authored；Dataset 默认只导出 quality A/B；C/D 留 Reference。",
    "quality_note": "low_quality_count = C（索引标题）+ D（垃圾），可检索但默认不进 Brief/Dataset。"
  },
  "items": [
    {
      "id": "f_9a1",
      "text": "用户偏好：Python 用 uv，不用 poetry",
      "origin": "authored",
      "quality": "A",
      "role": "user",
      "status": "active",
      "source_ref": "f:notes.md#L3",
      "valid_from": 1762934400000
    },
    {
      "id": "f_2b7",
      "text": "上次编译报错是 node:sqlite 扩展没开",
      "origin": "observed",
      "quality": "B",
      "role": "tool",
      "status": "retracted",
      "source_ref": "sess_9a:7",
      "valid_from": 1764547200000
    }
  ],
  "settings": {
    "keys": {
      "recall.resident.enabled": true,
      "recall.tool.enabled": false,
      "recall.trigger.enabled": true
    }
  },
  "privacy": {
    "path": "docs/privacy.md",
    "note": "默认本地、零上传；/flywheel purge 级联删除"
  },
  "last_recall": {
    "query": "编译 报错",
    "hits": [
      {
        "id": "f_2b7",
        "kind": "fact",
        "text": "上次编译报错是 node:sqlite 扩展没开",
        "trust": "T1",
        "source_ref": "sess_9a:7",
        "date": "2026-11-30",
        "score": 0.83,
        "tokens": 24
      }
    ],
    "tokens": null,
    "latency_ms": 12.4,
    "at": 1764513540000,
    "reason": "ok"
  }
}
```

### 2.1 字段表

| 字段 | 类型 | 必填 | 客户端行为 |
|---|---|:--:|---|
| `version` | int | 否 | `2` 起带 `brief`/`dataset`/`items`（T9.4）；旧文件缺这三项时降级为空态，不报错 |
| `generated_at` | ISO string | **是** | 概览「生成时间」；缺失显示 `—` |
| `db.facts` | int | **是** | 概览「事实」 |
| `db.utterances` | int | **是** | 概览「话语」 |
| `db.size_bytes` | int | **是** | 概览「数据库大小」，格式化为 B/KB/MB |
| `db.paused` | bool | **是** | true → 概览顶部 warn 色暂停横幅 + `采集状态=已暂停` |
| `db.paused_reason` | string | **是** | 暂停原因；空串显示 `—` |
| `db.path` | string | 否 | 保留字段，面板不展示（隐私） |
| `db.schema` | int | 否 | 预留（DB user_version），面板不展示 |
| `profile.slots[]` | array | **是** | 5 槽逐个渲染；`slot` 只认 `constraints/goals/identity/stack/style`，未知槽名原样显示 |
| `profile.slots[].slot` | string | **是** | 槽名；空字符串的槽被丢弃 |
| `profile.slots[].content` | string | **是** | 槽内容，`white-space: pre-wrap` |
| `profile.slots[].tokens` | int | **是** | 槽 token 计数（非负；非法值归 0） |
| `profile.slots[].budget` | int | 否 | 预算条分母；缺省按 §10.2 的 40/30/30/50/50 |
| `profile.text` | string | 否 | 编译后的完整常驻块（面板不直接展示，供调试） |
| `profile.tokens` | int | **是** | 概览「画像 token」与画像「合计 token」的分子 |
| `profile.max_tokens` | int | 否 | 分母；缺省 200（A6 硬上限）；Host 写 `cfg.recall.resident.maxTokens` |
| `profile.version` | int | **是** | 画像「版本」；只在文本变化时 +1（§10.1 缓存稳定） |
| `recent[]` | array | **是** | 检索的本地过滤语料；空数组 → 空态 |
| `recent[].id` | string | **是** | React key 与详情展开标识；与 text 都为空的条目被丢弃 |
| `recent[].text` | string | **是** | 卡片正文（Host 截断到 240 字） |
| `recent[].trust` | enum | **是** | `T0/T1/T2/T3/Q`（也接受 `user/tool/doc/inferred/quarantine`）；非法值按 `T3` |
| `recent[].source_ref` | string | **是** | 卡片 meta 与详情的「来源」；建议 `sessionId:seq` |
| `recent[].valid_from` | date/number | **是** | 卡片「日期」；ISO 字符串或 epoch ms，缺失显示空 |
| `recent[].quality?` | enum | 否 | `A/B/C/D`；缺失/非法按 `C`（Reference），与 `plugin/src/quality.js` 一致 |
| `recent[].role?` | enum | 否 | `user/assistant/tool`（`system` → `assistant`）；缺失/非法按 `unknown` |
| `recent[].source_kind?` | string | 否 | 预留，不展示 |
| `recent[].snippet?` | string | 否 | 详情「原文片段」；缺失显示「没有片段」 |
| `recent[].source_path?` / `source_line?` | string/int | 否 | 有 `source_path` 时详情出现「打开原文」，走 `tab.actions.openResource` |
| `settings.keys` | object | 否 | 开关初值；`settings.json` 存在时以后者为准 |
| `privacy.path?` | string | 否 | 设置页「打开 docs/privacy.md」的资源路径（相对会话工作区）；不可解析时不显示按钮 |
| `privacy.note?` | string | 否 | 预留；面板以 i18n 文案为准 |
| `last_recall` | object\|null | 否 | 与 `last-recall.json` 同构；Host 只在 `/flywheel recall` 与 `memory_recall` 工具后写入，其余命令为 `null` |
| `brief` | object | v2 | 交接包投影；缺失 → 「交接包」视图空态 |
| `brief.hash` | string | v2 | Brief 内容哈希（sha256 hex）；头部只显示**前 12 位** |
| `brief.tokens` | int | v2 | Brief token 数（≤2000） |
| `brief.generated_at` | ISO string | v2 | 生成时间 |
| `brief.sections[]` | array | v2 | `{title, lines}`：五个章节及行数；**顺序由 Host 生成，客户端不硬编码**；空数组视为空态 |
| `brief.counts` | object | v2 | 质量门计数（`plugin/src/brief.js`）：`authored`、`authored_ab`、`observed`、`excluded_observed`、`excluded_low_confidence`、`excluded_inactive`、`excluded_quality`、`by_quality:{A,B}`；缺失按 0 |
| `brief.counts.excluded_quality` | int | v2 | 被质量门排除的 authored 行数（C：留 Reference），Brief 视图显示「C 留 Reference」 |
| `brief.counts.by_quality` | object | v2 | `{A, B}`：实际进入 Brief 的 A/B 行数，Brief 视图显示「质量 A/B」 |
| `brief.headings` | int | 否 | 进入 Brief 的标题型行数（目标 0）；Host 可能不写，客户端按 0 |
| `brief.markdown` | string | v2 | 完整 Markdown 原文；用 `white-space: pre-wrap` 原样渲染，**不转 HTML** |
| `dataset` | object | v2 | 训练集投影（quality gate 之后的 **eligible** 行）；缺失 → 「训练集」视图空态 |
| `dataset.candidates` | int | v2 | 候选行数（fact + utterance + episode，含未过质量门的行） |
| `dataset.rows` | int | v2 | **eligible 行数**（= `dataset.eligible`）：quality A/B **且** role user/tool **且** live；**不是导出行数**（去重/PII/配额只在 `train/export.mjs` 做） |
| `dataset.eligible` | int | v2 | 与 `rows` 相同；面板字段显式为 eligible 语义（缺失时回退 `rows`） |
| `dataset.by_origin` | object | v2 | `{authored, observed}`：**eligible 行**分源计数 |
| `dataset.by_origin_all` | object | v2 | T9.7 兼容别名，当前等于 `by_origin`；面板不展示 |
| `dataset.by_quality` | object | v2 | `{A,B,C,D}`：**eligible 行**的质量分布（C/D 恒为 0，因为已过质量门） |
| `dataset.by_role` | object | v2 | `{user, tool, …}`：eligible 行的角色分布 |
| `dataset.authored_ratio` | number | v2 | authored 占比（0–1，Host round3）；缺失时客户端按 `by_origin` 推导 |
| `dataset.low_quality_count` | int | v2 | 全库 C+D 行数（可检索，但**仅 Reference**，默认不进 Brief/Dataset） |
| `dataset.avg_len` | number | v2 | eligible 行平均码点长度（一位小数） |
| `dataset.heading_ratio` | number | v2 | eligible 行中标题型占比（0–1，Host round3；面板显示为百分比） |
| `dataset.train` / `dataset.val` | int | v2 | train/val 行数 |
| `dataset.generated_at` | ISO string | v2 | 生成时间 |
| `dataset.origin_note` | string | v2 | origin/质量说明；缺失时用内联文案「Brief 只取 quality A/B 且 authored，Dataset 默认只导出 quality A/B」 |
| `dataset.quality_note` | string | v2 | 质量说明（low_quality_count 的 C/D 含义）；缺失时用内联 fallback 文案 |
| `items[]` | array | v2 | 可操作条目：详情 / 忘记 / 恢复 / 编辑；每个条目都带 `origin` + `quality` + `role` |
| `items[].id` | string | v2 | 动作命令的 `<id>`（如 `f_x`），React key |
| `items[].text` | string | v2 | 正文；编辑时作为 textarea 预填值 |
| `items[].origin` | enum | v2 | `authored` / `observed`；缺失或非法按 `observed`（与 Host `normalizeOrigin` 一致） |
| `items[].quality` | enum | v2 | `A/B/C/D`；缺失或非法按 `C`（Reference） |
| `items[].role` | enum | v2 | `user/assistant/tool`（`system` → `assistant`）；缺失或非法按 `unknown` |
| `items[].status` | enum | v2 | `active` / `retracted`；缺失或非法按 `active`；决定显示「忘记」（active）还是「恢复」（retracted） |
| `items[].source_ref` | string | v2 | 详情「来源」 |
| `items[].valid_from` | date/number | v2 | 详情「日期」；ISO 或 epoch ms |

### 2.2 `recent` 的语义

`recent` 是**投影**，不是新事实源：按 `valid_from` 倒序的 ≤20 条 active 事实（含 trust/来源/日期）。
面板搜索只是在它上面做本地子串过滤（多词 AND）：

- 搜索**不触发** Host 检索、不触发模型调用、不写会话；
- 真正的打分召回只有 `/flywheel recall <词>`（Host 侧 `recall.search()`）或 `memory_recall` 工具；
- 两者在「检索」视图里可区分：输入内容等于最近召回的 `query` 时展示 Host 命中（带 score/tokens），
  否则展示本地过滤（无 score）。

### 2.3 `brief`（交接包，只读 quality A/B 且 authored）

Brief 与 Dataset 是**两种输出，不混**：

- Brief 只收 **quality A/B 且 `origin='authored'`**（人工笔记、docs sources、迁移的 stack 行）、
  active 且未过期的行；observed 的行、C/D 行**永远不出现**在 `brief.markdown` 里。
  `counts.excluded_quality` 显示被质量门排除的 C 行数（C/D 仅 Reference）。
- 章节顺序由 Host 的 `compileBrief()` 数据驱动（当前为 禁项 / 名片 / 操作手册 / 项目状态 / 来源与日期），
  **客户端不硬编码顺序**；每行以 `（来源 <source_ref> · <YYYY-MM-DD>）` 结尾。
- 面板头部显示 `hash` 前 12 位、`tokens`、`counts.by_quality` 的 A/B 数、
  `counts.excluded_quality`（C 留 Reference）、章节数与生成时间，并提示 `/flywheel brief` 可重新生成；
  `white-space: pre-wrap` 原样渲染 Markdown（不解析 HTML，避免注入）。
- `markdown` 为空且 `sections` 为空 → 空态（提示运行 `/flywheel brief`），不是错误。

### 2.4 `dataset`（训练集，eligible 的 quality A/B 行）

Dataset 是训练语料投影，**不是导出行数**：`rows` / `eligible` 为 **eligible** 行数
（quality A/B **且** role user/tool **且** live），`candidates` 是全部候选行（含未过质量门的行），
`by_origin` 给出 eligible 行的 authored/observed 两个数，`by_quality` 给出 A/B/C/D 分布
（C/D 恒为 0），`by_role` 给出 user/tool 分布，`authored_ratio` 是 authored 占比
（如 `0.029` → 面板显示 `2.9%`），`train`/`val` 是 eligible 行的切分；
`avg_len` 是平均长度，`heading_ratio` 是标题占比（`0.029` → `2.9%`），
`low_quality_count` 是全库 C+D 行数（**C/D 仅 Reference**，可检索但默认不进 Brief/Dataset）。
去重 / PII / 配额只在 `train/export.mjs` 做，面板不重复这些阶段。

- 面板「训练集」视图显示紧凑的**质量摘要**：candidates、eligible `rows`（标签明确为 eligible）、
  A/B/C/D 计数、`avg_len`、`heading_ratio`（百分比）、`low_quality_count`、train/val、
  `authored_ratio`、origin 徽章与说明。
- **quality 过滤**（T10.7）：`All / A / B / C / D` 按钮在客户端按 `item.quality` 过滤 `items[]`，
  不触发 Host 命令、不写文件；状态存在面板 React state（**不是 localStorage**），
  「刷新 / load()」保留当前过滤，重新打开 tab 回到 `All`。过滤后为空时显示
  「当前质量过滤下没有条目」空态，与原 `items[]` 空态区分。
- `items[]` 列表每行带 origin 徽章、**quality 徽章**与 **role 徽章**（user/tool/assistant/unknown）
  以及 active/retracted 状态；详情里同样展示 quality/role。
- 说明文案固定表达「Brief 只取 quality A/B 且 authored，Dataset 默认只导出 quality A/B」，
  避免把两个输出混为一谈，也避免暗示 C/D 会被导出。
- 缺字段容错：`by_origin` / `by_quality` / `by_role` 缺失按 0；`eligible` 缺失回退 `rows`；
  `authored_ratio` 缺失时按 `authored / (authored + observed)` 推导；`rows=0` 显示空态文案。

### 2.5 `items[]` 动作与两段确认

每个条目：**详情**（展开 source_ref/日期/origin/quality/role/status/片段）、**忘记**（仅 `status='active'`）、
**恢复**（仅 `status='retracted'`）、**编辑**（textarea 预填 `text`，保存为确认动作）。

动作走 Host 命令通道（`ctx.remote.commands.execute(sessionId, line, [], signal)`），命令串精确为：

```
/flywheel forget <id>
/flywheel restore <id>
/flywheel edit <id> <text>
```

**两段确认**：第一次点击只进入确认态，按钮变成「确认忘记？/确认恢复？/确认保存？」并出现「取消」；
第二次点击才执行，点「取消」回到原状态、不发命令。执行成功后调用 `load()` 重读 `panel.json`
（状态与列表随之刷新）；失败时在条目下方显示错误文案（命令通道不可用 → `commands_unavailable`，
Host 返回 `kind:"error"` 或 Remote 失败 → `action_command_failed`），不会静默。

- 「编辑」的文本为空（trim 后）时只显示「编辑文本不能为空」，**不发命令**。
- 动作与设置一样会在会话里留下一条命令记录（零模型调用）；面板自身不写任何文件。

## 3. `last-recall.json`（召回 + 打开面板）

```json
{
  "query": "编译 报错",
  "hits": [
    {
      "id": "f_2b7",
      "kind": "fact",
      "text": "上次编译报错是 node:sqlite 扩展没开",
      "trust": "T1",
      "source_ref": "sess_9a:7",
      "date": "2026-11-30",
      "score": 0.83,
      "tokens": 24
    }
  ],
  "tokens": null,
  "latency_ms": 12.4,
  "at": 1764513540000,
  "reason": "ok"
}
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|:--:|---|
| `query` | string | **是** | 回填到检索输入框；召回为空时仍保留查询（用于「无结果」状态） |
| `hits[]` | array | **是** | 命中卡：`id/kind/text/trust/source_ref/date/score/tokens`；可选 `channels/snippet/source_path/source_line`（当前 Host 不写） |
| `hits[].score` | number | 否 | Host 重排分（0–1）；有则卡片显示「分数」 |
| `hits[].tokens` | int | 否 | 卡 token 数 |
| `hits[].channels` | string[] | 否 | 证据通道（`A` 分词 FTS / `A2` 原文 FTS / `C` 图扩展 / `D` 深召回）；当前 Host 不写 |
| `tokens` | int \| null | **是** | 本次注入块 token；Host 当前写 `null`，客户端按 0 展示 |
| `latency_ms` | number | **是** | 召回耗时（ms） |
| `at` | number | **是** | 召回时间，**epoch 毫秒**（客户端也接受 ISO 字符串） |
| `reason` | string | 否 | 弃答决策（`ok`/`ambiguous`/`empty`…），面板暂不展示 |
| `ui` | `"panel"` \| `"none"` | 否 | **前向兼容**：当前 Host 不写。写了 `"none"` 则客户端不打开面板；其他值/缺失按打开处理 |

**打开语义**（`plugin/client.js::openFromCommand`）：

1. 只响应 `command/executed` 且 `name === 'flywheel'`、`result.kind === 'success'`；
2. 读 `last-recall.json`；`ui === 'none'` 直接放弃；
3. `at` 必须是**新鲜**的（`|now − at| ≤ 10 s`）；缺失或不可解析时按新鲜处理（兼容旧 Host）；
4. `query` 与 `hits` 都为空 → 不打开（没有内容可展示）；
5. `ctx.sidebarRight.openTabIn(sessionId, 'flywheel-memory', { params: { q: query } })`。

Host 只在 `/flywheel recall` 与 `memory_recall` 工具后重写该文件，所以「`set`/`note`/`panel` 把旧召回误当新召回」只可能发生在
recall 后 10 s 内的其他命令上——这是可接受的行为；需要严格抑制时 Host 可写 `ui:"none"`。

## 4. `settings.json` 与设置机制

### 4.1 为什么是「Host 命令」而不是「写文件」

`workspaceFiles` Remote 是**只读**的（只有 `list/read/readBytes/search/stat/changes`，没有 write）。
client 侧没有工作区写权限，所以 `plugin/client.js` 的选择是：

> 开关 → `ctx.remote.commands.execute(sessionId, '/flywheel set <setting key> true|false', [], signal)`
> → Host `handlers.set`：校验白名单 → `db.setMeta('settings.<key>', value)`（持久化真相）
> → `writeSettings(cwd, snapshot)` + `refreshPanel(cwd)` → 命令成功返回 → client 重读两个文件。

不使用 `localStorage`：它只存在浏览器，Host 注入决策读不到，会让「关掉开关」看起来生效但实际仍注入。

命令通道不可用（Host 没挂 `commands` Remote）时，面板显示
`设置通道不可用：Host 未挂载 commands Remote，且面板没有写入权限。`，开关回滚到原值——不假装保存成功。
实测当前 Web 构建里 `@deepseek-ai/dsh-api-remotes/client.js` 已包含 `@deepseek-ai/dsh-commands` 的
`commands/execute` 远程方法（`createTypertRemoteInfo` 的 `methods["commands/execute"]`），因此该通道可用。

### 4.2 三个开关的 key

| 面板开关 | 设置 key | 默认 | 生效范围 |
|---|---|:--:|---|
| 常驻画像 | `recall.resident.enabled` | true | §10.2 常驻块（≤200 token） |
| 工具召回 | `recall.tool.enabled` | true | `memory_recall` 工具（≤400 token） |
| 触发卡 | `recall.trigger.enabled` | true | 触发式 ≤3 卡 |

命令语法（Host 已实现，白名单见 `plugin/index.js::SETTING_KEYS`）：

```
/flywheel set recall.resident.enabled false
/flywheel set recall.tool.enabled true
/flywheel set recall.trigger.enabled true
```

- value 接受 `true|false|on|off|1|0|yes|no`；未知 key → `kind:"error"` 并列出可用 key；
- 成功后先写 DB meta 和 `settings.json`、再刷新 `panel.json`，最后返回 `{kind:"success"}`，
  保证 client 立刻重读能看到新值；
- 开关变更零模型调用，但会在会话里留下一条 `/flywheel set …` 命令记录（`command/run`/`command/done`）——
  这是命令通道的固有成本，M5 接受；要零噪音需 Host 侧另开专用 RPC（不在本阶段范围）。

### 4.3 `settings.json`

Host 实际写：

```json
{
  "keys": {
    "recall.resident.enabled": true,
    "recall.tool.enabled": false,
    "recall.trigger.enabled": true
  },
  "updated_at": "2026-11-30T14:39:30.000Z"
}
```

客户端的合并规则（`settingsModel()`）：

1. `settings.json.keys` 中存在的布尔值优先；
2. 否则用 `panel.json.settings.keys`；
3. 两者都没有 → 默认 `true`（与 `plugin/src/config.js` 的 `DEFAULTS`、Host `settingsSnapshot()` 一致）。

`settings.json` 是**投影**；真正的持久化真相是 DB 的 `meta` 表（`settings.<key>`），重装/重启后仍在。
Host 的 `refreshPanel` 每次把同一份快照写进 `panel.json.settings.keys`，因此两个文件正常情况下一致。

## 5. Host 侧实现（已接线，供维护对照）

### 5.0 实现状态

| 部分 | 位置 | 状态 |
|---|---|---|
| 右栏 tab、**7 视图**（含 Brief/Dataset）、本地过滤、设置开关、条目动作、命令联动、i18n、**质量摘要 + quality 过滤**（T10.7） | `plugin/client.js` | **完成**（`node test/run.mjs ui` / `wp6` / `m5` 覆盖） |
| 面板数据契约（v2） | `docs/panel-data.md` | **完成**（本文件） |
| 人工验收清单（14 项） | `eval/MANUAL.md` | **完成** |
| `panel.json` / `last-recall.json` / `settings.json` 写入 | `plugin/index.js::writePanel/writeLastRecall/writeSettings/refreshPanel` | **完成**（`panel.json` v2：`brief`/`dataset`/`items`） |
| `/flywheel set <key> <true\|false>` | `plugin/index.js::handlers.set`（DB meta + settings.json） | **完成** |
| `/flywheel recall <词>` 写 last-recall 并打开面板 | `plugin/index.js::handlers.recall` | **完成** |
| `/flywheel brief`、`/flywheel forget\|restore\|edit <id>` | `plugin/index.js`（T9.3/T9.4 Host 侧） | **T9.4 配套**：Brief 由 T9.3 编译，动作命令由 T9.4 Host 侧实现；客户端已按契约解析，缺字段/缺命令时降级显示错误文案而不白屏 |
| 隐私文档路径可解析 | Host 固定写 `privacy.path = 'docs/privacy.md'` | **有已知限制**：该路径相对**会话工作区**，若工作区不是插件仓库，`stat` 不命中；客户端只显示内联隐私说明（不给死链）。要出现「打开 docs/privacy.md」，把文档放到工作区 `docs/` 下，或让 Host 写一个可解析的相对路径 |

### 5.1 Host 现有实现要点（与 `plugin/index.js` 对齐）

```js
export const PANEL_DIR = '.dsh-flywheel'            // join(cwd, PANEL_DIR)

const cwdOf = (agent) => {
  const cwd = ctx.get?.('workingDirectory')?.get?.(agent?.session)   // 优先
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
}

// refreshPanel(cwd, extra): 读 db.stats() + profileNow() + recent facts + settingsSnapshot()
//   → writePanel(cwd, {version: 2, generated_at, db{...}, profile{...}, recent[...],
//                      brief{...}, dataset{...}, items[...], last_recall, settings{keys}, privacy})
// writeLastRecall(cwd, {query, hits, tokens, latency_ms, at, reason})  // recall / memory_recall 专用
// writeSettings(cwd, keys)                                             // set 专用
// handlers.set: SETTING_KEYS 白名单 → db.setMeta → writeSettings → refreshPanel → success
// handlers.forget/restore/edit: 校验 id → UPDATE fact.status/object → refreshPanel → success
```

Host 投影来源（都是既有纯函数/数据）：

- `db.stats()`（`counts.fact`、`sizeBytes`、`path`、`userVersion`）→ `db.*`；
- `profile.compile(db)`（`plugin/src/profile.js`）→ `profile.slots/tokens/version`，5 槽固定；
- `fact` 表最近 active 行（`substr(object,1,240)`、`source_ref`、`valid_from`、`quality`、`role`）→ `recent[]`；
- `compileBrief(db)`（`plugin/src/brief.js`）→ `brief{hash,tokens,generated_at,sections,counts,headings,markdown}`，
  只收 **quality A/B 且 authored**（T9.3/T9.4；`counts` 由 T10.5/6 增加）；
- `datasetStats(db)`（`plugin/src/dataset-stats.js`，复用 `quality.js` + `role.js` + `split.js`）→
  `dataset{candidates,rows,eligible,by_origin,by_origin_all,by_quality,by_role,authored_ratio,
  low_quality_count,avg_len,heading_ratio,train,val,generated_at,origin_note,quality_note}`
  （T10.5/6/T10.7）；`rows` 是 eligible 行数，去重/PII/配额由 `train/export.mjs` 负责；
- `fact` 表 active/retracted 行（`id/text/origin/quality/role/status/source_ref/valid_from`）→ `items[]`（动作列表）；
- `recall.search(db, query)` 的 hits（`{id,kind,text,trust,score,tokens,sources}`）→ `hits[]`，
  `sources[0].ref/date` 映射为 `source_ref/date`；
- 暂停状态：`meta['curation.paused']`/`curation.paused_reason` → `db.paused/paused_reason`。

## 6. 客户端行为（`plugin/client.js`）

- **一个右栏 tab**：`ctx.sidebarRightTabs.register({ id: '@local/dsh-flywheel', kind: 'flywheel-memory',
  keepMounted: true, title, guide: [{ id: 'memory', order: 10, … }] })`；
  注入清单固定为 `slots, locale, sidebarRight, sidebarRightTabs, remote, remote.workspaceFiles`
  （`commands` Remote 在点击时通过 `ctx.remote.commands` 惰性访问，不写进 inject——缺失时面板要能降级渲染，
  而 Cordis 的 inject 缺失会挂起整个插件）。
- **七个视图**：`overview / brief / dataset / profile / search / recall / settings`；来源详情是卡片内展开，
  不单独开 tab。Brief 视图用 `white-space: pre-wrap` 渲染 `brief.markdown`（不转 HTML），头部显示
  `tokens`、`counts.by_quality` 的 A/B 数与 `counts.excluded_quality`（C 留 Reference）；
  Dataset 视图显示 eligible 质量摘要 + `items[]` 动作列表。
- **quality 过滤（T10.7）**：Dataset 视图的 `All / A / B / C / D` 按钮按 `item.quality` 在浏览器内过滤
  `items[]`（`filterByQuality` 纯函数），状态在面板 React state（**不是 localStorage**），不触发 Host
  命令、不写文件；过滤后为空显示「当前质量过滤下没有条目」。`items[]` 每行显示
  origin / **quality** / **role**（user/tool/assistant/unknown）徽章与 active/retracted 状态。
- **读取**：`Promise.all` 读三个文件，各自 not-found → `undefined`；聚合结果带 `missing` 标记供空状态文案使用；
  `privacy.path` 用 `stat` 探测，结果放 `privacy_available`。
- **容错**：所有字段经 `normalizePanel/normalizeRecall/normalizeSettings` 归一化，`brief`/`dataset`/`items`
  也各有归一化函数（缺字段 → 空态/默认值），非法类型不抛错；非 object 的 JSON 当作空对象；
  坏 JSON → 视图错误态（显示「读取失败: …」），不白屏；`at` 同时接受 epoch ms 与 ISO 字符串。
- **i18n**：`ctx.locale.register('dshFlywheel', { zh, en })`，全部文案走 `t(key)`；
  测试 `test/ui.mjs` 校验两份字典键集完全一致（含 T10.7 的 `quality*` / `role*` / `brief*` 键）。
- **主题**：只用 `var(--dsw-alias-*)`（label-primary/secondary/tertiary、border-l3、interactive-bg-hover、
  state-success/warn/error/business-primary），不引入自定义颜色。
- **安全**：无 `fetch`/`XMLHttpRequest`/`http(s)://`、无 `innerHTML=`/`dangerouslySetInnerHTML`、
  React 元素构建 DOM；不读 `localStorage`；不写文件。
- **动作**：`runAction(action, id, text)` 注入；`forget/restore/edit` 都是 Host 命令，两段确认
  （`beginConfirm`/`isConfirming`/`cancelConfirm` 纯函数），成功后 `load()` 重读 `panel.json`，
  失败显示 `actionFailed: …`（`commands_unavailable` / `action_command_failed`）。
- **命令联动**：`ctx.on('command/executed', (sessionId, name, result) => …)`，`name === 'flywheel'` 时读
  `last-recall.json`，`ui !== 'none'` 且 `at` 新鲜（≤10 s）且 `query`/`hits` 非空才
  `openTabIn(…, { params: { q } })`。
- **刷新**：面板内「刷新」按钮 + `tab.actions.bindCommands({ refresh })`；设置保存、条目动作后自动重读。

## 7. 手动重载客户端 bundle（4 步，含已知限制）

`plugin/client.js` 是浏览器侧 bundle，`dsh web` 在启动时装载它；**没有** Vite dev 通道时改文件不会热更新。
要看到新面板：

1. （可选，最快）在 DSH 源码 checkout 里保持 `pnpm run dev:web` 运行，client-plugin HMR 接收器会重建并热替换；
2. 没有 `dev:web` 时，只能重启 Web 服务：`systemctl --user restart dsh-web.service`；
3. 浏览器刷新 `http://127.0.0.1:3080`；
4. 右侧栏 → 指南里的「记忆飞轮」卡片（或 `/flywheel recall <词>` 自动打开；`/flywheel panel` 只刷新快照、不负责开 tab），确认面板渲染。

**已知限制（自动化验证到不了这一步）**：`node test/run.mjs wp6` 只做静态/无头检查——不能重启当前正在服务的
`dsh-web`（会杀掉执行测试的会话），也不需要浏览器。因此「面板真的渲染出来」「点击真的生效」只能由
`eval/MANUAL.md` 的人工清单确认；第 1 步的 `pnpm install` **不需要**（插件已在 profile 里 `link:`）。

**怎么确认 bundle 真的被装载**：打开 GUI 后在 DevTools Console 执行
`performance.getEntriesByType('resource').filter(e => e.name.includes('@local/dsh-flywheel')).length`，
应为 1；或直接请求 `http://127.0.0.1:3080/plugins/??@local/dsh-flywheel/client.js` 应返回 200 而不是 404。
如果 profile 是在服务启动**之后**才加入 flywheel 的，这两个检查都会失败（服务只在启动时枚举插件），
此时必须重启 `dsh-web.service`——这正是本阶段无法自动化的那一步。

## 8. 验收对应关系

| 层 | 证据 |
|---|---|
| 自动（无头） | `node test/run.mjs ui --no-color`（全 UI 契约）或 `wp6 m5`：bundle 语法/注册/注入白名单/无网络与无 innerHTML/契约字段/缺失字段容错/Brief 与 Dataset v2 解析/**质量摘要与 quality 过滤**/items quality·role/动作命令串/两段确认/设置命令与重读/召回打开面板/MANUAL 结构 |
| 人工（G6） | `eval/MANUAL.md` 14 项，逐条填「结果」；14/14 才过 |
| 契约评审 | 本文件 §2–§6 与 `plugin/client.js` 顶部注释、`plugin/index.js` 的 `refreshPanel`（v2） |

> T10.7 增量：`node test/ui.mjs` 的 `ui` suite 另断言 12 个新 i18n 键在 zh/en 均存在、
> `QUALITY_FILTERS`（All/A/B/C/D）已注册、以及 `dataset.candidates/eligible/by_quality/by_role/
> avg_len/heading_ratio/low_quality_count` 与 `brief.counts.excluded_quality/by_quality` 被解析和渲染。
