# Flywheel 使用手册（可交互）

> 适用版本：插件 0.3.0 / schema v5（T10 完成后的状态）。本手册按“照着敲、照着点”的顺序写，每一步都写了**你应看到什么**。全程默认零在线模型调用；只有 `/flywheel note` 会花 1 次模型调用（可关）。

---

## 1. 它是什么

Flywheel 是 DSH 的本地记忆插件：把会话、文档、手工笔记沉淀成一个本机 SQLite 库，再向两个**不同用途**的方向输出。

| | **Brief（交接包）** | **Dataset（训练集）** |
|---|---|---|
| 给谁 | 人和**任何** LLM（换模型也能用） | 训练管道（未来本地微调） |
| 内容 | 名片、操作手册、禁项、项目状态、来源与日期（只收 quality A/B + authored） | 会话轨迹、偏好对、弃答集，逐行带 `origin`/`quality`/`role` |
| 形态 | Markdown，≤2000 token | JSONL + datasheet |
| 入口 | `/flywheel brief` / 面板「交接包」 | `node train/export.mjs` / 面板「训练集」 |

一句话：**Brief 是“上任交接”，Dataset 是“行为记录”，Reference 是“可检索的原文”；同一个库，三条投影，不混用。**

关键默认值：

- 每轮注入 **0 token**（常驻画像默认关，需要时再开）；
- 采集、召回、Brief、导出都**不联网、不调用模型**；
- 所有数据在 `~/.dsh/.dsh-flywheel/flywheel.db`，删除会话会级联删除相关记忆；
- 质量档是**确定性规则**（A 笔记 / B 段落 / C 索引标题 / D 垃圾）：Brief 只取 A/B，Dataset 默认只导出 A/B，C/D 留在 Reference 仍可检索，不删除。

---

## 2. 30 秒上手

在 DSH 聊天框（不是终端）依次输入：

```
/flywheel status
```

应看到：库路径、事件/事实/话语计数、画像 token、采集状态。

```
/flywheel doctor
```

应看到 5 项全 PASS：sqlite+FTS5、数据目录可写、会话日志可读、dsh-stack 未启用、数据库版本。

打开右栏：点会话右上角的「打开右侧边栏」→ 点「记忆飞轮」。应看到 7 个视图：

```
概览 · 交接包 · 训练集 · 画像 · 检索 · 最近召回 · 设置
```

然后试一条：

```
/flywheel recall 编译
```

面板会自动打开并切到「检索」，显示命中条数、分数与 token。

---

## 3. 界面地图（右栏 7 个视图）

| 视图 | 你会看到 | 能做什么 | 花费 |
|---|---|---|---|
| **概览** | 数据库大小、事实/话语数、画像 token、采集状态、生成时间 | 点「刷新」重读快照 | 0 |
| **交接包** | hash 前 12 位、token 数、章节数、生成时间、Markdown 正文 | 读；重新生成用 `/flywheel brief` | 0 |
| **训练集** | 总量、train/val、authored/observed 分源、条目列表 | 条目：详情 / 忘记 / 编辑 | 0 |
| **画像** | 5 个槽：约束/目标/身份/技术栈/风格，各自 token/预算 | 看预算是否接近上限 | 0 |
| **检索** | 搜索框 + 结果卡（正文、trust、来源、日期） | 本地即时过滤，输入即筛，不回车 | 0 |
| **最近召回** | 最近一次 `memory_recall` 的 query/时间/延迟 | 看召回是否发生 | 0 |
| **设置** | 3 个开关 + 隐私说明 | 开关、打开 `docs/privacy.md` | 0 |

面板读取的是工作区快照 `<工作区>/.dsh-flywheel/panel.json`；数据是**命令驱动**的，重启后建议先敲一次 `/flywheel panel` 或 `/flywheel brief` 再刷新。

---

## 4. 命令手册

所有命令都在 DSH 聊天框输入，前缀 `/flywheel`。

| 命令 | 作用 | 模型调用 | 备注 |
|---|---|---|---|
| `status` | 采集/库/画像状态 | 0 | 最常用的体检 |
| `doctor` | 5 项环境自检 | 0 | 迁移/升级后先跑 |
| `recall <词>` | 检索并打开面板 | 0 | 与 `memory_recall` 同通道 |
| `note <一句话>` | 手工记一条经验 | **1 次审校**（`capture.review.enabled=false` 可关） | 写 `notes.md` + authored fact；失败回退原句 |
| `brief [--out <路径>]` | 生成交接包 | 0 | 默认写 `<工作区>/.dsh-flywheel/BRIEF.md`，≤2000 token |
| `sources [--sync]` | 列出/同步文档索引源 | 0 | 需先在 profile 配 `sources` |
| `curate [--state]` | 跑策展管线 / 看队列 | 0 | 先把新事件提炼成事实 |
| `panel` | 刷新右栏快照 | 0 | 重启后刷新用 |
| `set <key> <true\|false>` | 运行时开关 | 0 | 写 `settings.json` + `meta` |
| `forget <id>` | 忘记一条（active→retracted） | 0 | 可恢复 |
| `restore <id>` | 恢复被忘记的 | 0 | 面板里暂时点不到时用这条 |
| `edit <id> <新文本>` | 以新版本替换（旧版本保留） | 0 | 可追溯 |
| `export <path.jsonl>` | 导出事实（含溯源） | 0 | 与下面的训练集导出不同 |
| `backup [path]` | VACUUM INTO 备份 | 0 | 升级前跑一次 |
| `purge --session <id>` / `--all` | 级联删除 | 0 | 不可逆，先 backup |
| `eval` | 跑内置评测 | 0 | 见 `eval/` |

重启命令 `/restart` 已拆成独立插件 [`dsh-restart-cmd`](https://github.com/Lime634/dsh-restart-cmd)（v0.1.0）：通过 systemd 在 2 秒后重启 `dsh-web`，零模型调用。工具进程会随服务一起退出，所以重启必须交给 systemd manager；安装与配置见该仓库 README。

设置键（`set` 可用）：

| 键 | 默认 | 含义 |
|---|---|---|
| `recall.resident.enabled` | **false** | 常驻画像注入（≤200 token/轮）；开会花每轮 token |
| `recall.tool.enabled` | true | `memory_recall` 工具召回（≤400 token/次，仅调用时） |
| `recall.trigger.enabled` | true | 触发卡注入（≤3 张） |

---

## 5. 典型工作流

### A. 日常：什么也不做，需要时再查

1. 正常聊天，事件自动入库（零模型、零注入）；
2. 想找旧事：`/flywheel recall <关键词>` 或面板「检索」；
3. 想确认采集是否正常：`/flywheel status`。

### B. 写一份交接包（给新 LLM 或新同事）

1. 写一条经验（会审校一次，把口语改成书面、统一术语）：

   ```
   /flywheel note 我们统一用 uv 管理 Python 依赖，不要用 pip 装全局
   ```

   应看到：`note → fact … → notes.md:L<n>`，并在 `.dsh-flywheel/last-capture.json` 留审校记录。

2. 生成 Brief：

   ```
   /flywheel brief
   ```

   应看到：`hash … · ≤2000 tok · 5 节`；文件在 `<工作区>/.dsh-flywheel/BRIEF.md`。

3. 把 BRIEF.md 整段粘给任何模型，或作为新会话第一条消息。推荐提示词：

   ```
   先读下面的交接包，按「禁项」执行、按「操作手册」做事；缺信息再问我。
   <粘贴 BRIEF.md>
   ```

### C. 导出训练集

```bash
cd dsh-workspace/flywheel
node train/export.mjs --db ~/.dsh/.dsh-flywheel/flywheel.db --out ./dataset
```

产物：`train.jsonl`、`dev.jsonl`、`datasheet.md`、`manifest.json`。默认只导出 **quality A/B + role user/tool**；看 `manifest.json` 的 `rows.by_quality` / `by_role` / `by_origin` / `avg_len` / `heading_ratio` 与 `dropped_by_reason`，datasheet §2.4–2.5 写明三态与配额。常用开关：

```bash
node train/export.mjs --db ~/.dsh/.dsh-flywheel/flywheel.db --out ./dataset --dry-run   # 先看统计不落盘
node train/export.mjs ... --origin authored|observed|both      # 按来源收窄（默认 both）
node train/export.mjs ... --include-reference                  # 显式收 C（索引标题）
node train/export.mjs ... --include-assistant                  # 显式收 assistant（默认防递归退化）
node train/export.mjs ... --authored-ratio 0.5 --domain-ratio 0.3
```

### D. 让文档也进 Brief

1. 在 `~/.dsh/profiles/web/cordis.patch.yml` 的 flywheel `config` 下加：

   ```yaml
   sources:
     - { name: dsh, path: /path/to/docs }   # 默认提正文段落（quality=B），标题不再当知识
     # 旧行为可显式写：kind: headings（索引标题，C 档）或 kind: entries
   ```

2. 重启后：

   ```
   /flywheel sources --sync
   /flywheel curate
   /flywheel brief
   ```

### D2. 质量三态与迁移（T10）

- **真实笔记**：`node scripts/import-notes.mjs --notes dsh-workspace/.dsh-stack/notes.md --to ~/.dsh/.dsh-flywheel/flywheel.db --dry-run` 先看 4 条；去掉 `--dry-run` 后写入 `quality=A / origin=authored / role=user`，按内容幂等。
- **503 条迁移索引**：schema v5 自动把 `subject=stack:*` / `import-stack.md` 的行降为 `C/reference`，**不删除**；`node scripts/migrate-quality.mjs --db <db> --json` 可重跑审计（`stack_rows=503`、`stack_non_c=0` 即通过）。
- **Brief 验证**：`/flywheel brief` 或编译 API，应看到 `quality A/B`、标题 0 条、禁项在最前、token ≤2000。
- **面板**：Dataset 视图新增 A/B/C/D 计数、平均长度、标题占比、`low_quality_count`，以及 All/A/B/C/D 质量过滤；`rows` 是 **eligible** 数，不等于导出行数（去重/隐私/配额在导出时发生）。

### E. 删除与备份

```
/flywheel backup            # 先备份
/flywheel purge --session <session-id>   # 删某个会话的级联数据
/flywheel purge --all       # 全删（不可逆）
```

---

## 6. 数据与隐私

| 数据 | 位置 |
|---|---|
| 主库 | `~/.dsh/.dsh-flywheel/flywheel.db` |
| 面板快照 | `<工作区>/.dsh-flywheel/panel.json` |
| 设置 | `<工作区>/.dsh-flywheel/settings.json` |
| 交接包 | `<工作区>/.dsh-flywheel/BRIEF.md` |
| 手工笔记原文 | `<工作区>/.dsh-flywheel/notes.md` |
| 审校记录 | `<工作区>/.dsh-flywheel/last-capture.json`、`captures.jsonl` |

原则：本地优先、不联网、不上传、不调用模型（除显式 `note` 审校）；隐藏/忘记只改状态，不删原文；`purge` 才做级联删除。

---

## 7. 排障

| 现象 | 原因 | 处理 |
|---|---|---|
| `/flywheel` 未知命令 | 插件未加载 / 服务未重启 | `systemctl --user restart dsh-web.service`，刷新页面 |
| 面板动作报 `cannot get property "remote.commands" without inject` | 旧 client 少了注入槽（T9 验收已修） | 刷新页面；仍报则确认 `plugin/client.js` inject 含 `remote.commands` |
| 忘记后面板找不到「恢复」 | 已知限制 F2：retracted 条目被 active 的前 30 条挤掉 | 用 `/flywheel restore <id>`（id 见 `panel.json` 或命令回执） |
| 面板「训练集」数字大于导出行数 | 面板计的是 eligible A/B（含话语/小结），导出行还经过去重/PII/配额 | 看面板 `dataset.quality_note`；以 `manifest.json` 为准 |
| `doctor` 报 EROFS / 只读 | 沙箱对 `~/.dsh` 只读 | 在正常终端跑，或 `--root=<工作区路径>` |
| 数据库 locked | 并发写入 | 等 1 秒重试（已设 busy_timeout 5s） |
| 常驻注入想开 | 默认关 | `/flywheel set recall.resident.enabled true` |
| `/stack` 没了 | stack 已停用，记忆已迁入 flywheel | 用 `/flywheel`；团队工具在 `recycle-bin/dsh-stack-2026-12-01/` |

---

## 8. 已知限制（截至 T9 验收）

- **F1（T10 已缓解）**：面板「训练集」现在按 eligible A/B + role user/tool 统计 utterances/episodes，但**仍不等于导出行数**（去重、PII、配额在导出时发生）；以导出 `manifest.json` 为准。
- **F2**：忘记后的条目在 503 条规模下会掉出面板前 30 条，面板没有「恢复」入口；命令 `/flywheel restore <id>` 正常。
- 面板数据是快照，命令驱动；重启后先 `/flywheel panel`。
- 文档索引需手动配 `sources`，默认不索引任何文档。

---

## 9. 可交互验收清单（14 项）

逐项做，勾掉即验收完成：

- [ ] 1. 右栏出现「记忆飞轮」，7 个视图 chip 都在；概览有库大小/事实/话语/画像 token/状态/时间。
- [ ] 2. 切「检索」，输入已知事实里的词（如 `uv`）→ 即时过滤、无网络请求、显示「命中 N 条」。
- [ ] 3. 点结果卡「详情」→ 展开来源、日期、token；有 `source_path` 时「打开原文」可用。
- [ ] 4. 切「画像」→ 恰好 5 槽（约束/目标/身份/技术栈/风格），显示 token/预算。
- [ ] 5. 概览与画像的 token 一致，分母 200；无槽超过预算。
- [ ] 6. 「设置」关掉「工具召回」→ 立即显示「已保存」；`settings.json` 里为 false；再打开恢复 true。
- [ ] 7. 收起右栏，输入 `/flywheel recall 编译` → 10 秒内面板自动打开并回填查询。
- [ ] 8. 检索不存在的词 → 「命中 0 条」+换词提示，不报错。
- [ ] 9. 手动把 `panel.json` 的 `db.paused` 改 true 并刷新 → 概览出现暂停横幅；改回 false 后消失。
- [ ] 10. 设置底部「打开 docs/privacy.md」→ 打开右侧资源页，无死链。
- [ ] 11. 输入 `/flywheel brief` → 切「交接包」：hash、token（≤2000）、5 节、每行来源+日期；空态提示。
- [ ] 12. 切「训练集」→ 显示 eligible rows、A/B/C/D 计数、平均长度、标题占比、low_quality_count、quality 过滤；条目有 quality/role 徽章。
- [ ] 13. 条目点「忘记」→ 出现「确认忘记？」→ 再点执行 → 状态变 retracted；点「恢复」→ 确认后回 active。
- [ ] 14. 条目点「编辑」→ textarea 预填 → 改文本 →「保存」→「确认保存？」→ 执行后列表显示新文本。

> 第 12 项由 T10.7 扩展；第 13 项仍受 F2 影响。其余项应全部通过（T9 验收实测：1/2/4/5/6/7/8/10/11/13-forget/14-编辑面板 通过）。

---

## 10. 版本与证据

- 插件 0.3.0，schema v5（`quality`/`usage`/`role` 三态），测试 **391/391**。
- 迁移：stack 的 503 条已导入（`authored`）；`/team`、`/slop`、`/relay` 归档在 `dsh-workspace/recycle-bin/dsh-stack-2026-12-01/`。
- 相关文档：`ARCHITECTURE.md` §1.5（两种输出）、`docs/panel-data.md`（面板契约）、`docs/MIGRATION.md`（迁移）、`eval/MANUAL.md`（14 项验收原文）。
