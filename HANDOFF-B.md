# HANDOFF-B — 把 stack 的三个价值移植进 flywheel（两种输出）

> 前置：读 [ARCHITECTURE.md](ARCHITECTURE.md) §1.5（两种输出）、§6、§9.2、§10、§14.6；本文件替代旧的"stack 退役"结论。
> 状态：stack 已停用、503 条记忆已导入、`team/slop/relay` 已归档；flywheel 常驻注入已关（profile + 运行期 settings 双关）。

## 1. 为什么要做

`dsh-stack` 的价值不在存储，而在**写作与界面**；`flywheel` 的价值在**自动采集与训练语料**。两者是两种输出，不是同一个东西：

- **Brief（交接包）**：给人和任何 LLM 看的"上任交接"——名片、操作手册、项目状态。经过语义审校，Markdown，≤2k token。
- **Dataset（训练集）**：给训练管道的"行为记录"——会话轨迹、偏好对、弃答集、标签，JSONL + datasheet。

现状差距（逐一补齐）：

| 能力 | stack 有 | flywheel 现在 | 本计划 |
|---|---|---|---|
| 零每轮注入 | ✅ | 已用 settings 关掉 | T9.6 默认 off |
| 语义审校写作 | ✅ `/stack +` captureReview/captureResearch | ❌ 原样追加 | T9.2 |
| 成熟面板 | ✅ pin/show/来源 | 部分（detail/source/pin） | T9.4 |
| 文档自动索引 | ✅ sources | ❌ 只有会话 | T9.5 |
| 交接包输出 | 无（散在 notes.md） | ❌ | T9.3 |
| 训练集输出 | 无 | ✅ export | T9.7 加 origin 标记 |

## 2. 任务

| ID | 任务 | 产出 | DoD | 估时 |
|---|---|---|---|---|
| T9.1 | `origin` 字段：`authored` / `observed` | schema v4 迁移；import 映射 authored；测试 | 旧库升级不丢；`/flywheel brief` 只取 authored | 1.5h |
| T9.2 | `/flywheel note` 审校管线 | 复用 stack `captureReview`/`captureResearch`（归档在 `recycle-bin/dsh-stack-2026-12-01/index.js`，约 190 行与 700–760 行） | 1 次模型调用（research 可关）；失败回退原样追加 + 警告；写 notes.md 与 fact(origin=authored) | 3h |
| T9.3 | `/flywheel brief [--out]` | 编译 Markdown：名片/手册/禁项/项目状态/来源日期 | ≤2000 token；每条带 source_ref；可重复生成同 hash | 2h |
| T9.4 | 面板：Brief / Dataset 双视图 + forget/restore/edit | client.js | 10 项人工清单扩到 14 项；操作有确认 | 2h |
| T9.5 | docs sources 索引 | 配置 `sources: [{name,path,match,kind}]`；变更增量同步 | 改文件后 `/flywheel curate` 可见；source_kind 与 path 保留 | 2h |
| T9.6 | resident 默认 off | config 默认 false + settings 迁移 | 新库默认不注入；`/flywheel set` 可临时开 | 0.5h |
| T9.7 | Dataset 导出带 origin | export.mjs + datasheet | authored/observed 可分别统计；占比写入 datasheet | 1h |
| T9.8 | 测试与验收 | 新测试进 `test/run.mjs` | `--all` 全绿；Brief 与 Dataset 不混 | 1.5h |

合计约 13.5 h。

## 3. 关键约束

- **A1 不破**：除 T9.2 的 note 审校（显式人工触发、可关）外，其它路径零模型调用。
- **两种输出不混**：Brief 只读 authored + 高置信 profile；Dataset 两者都收但打 `origin`，datasheet 必须分开统计。
- **不重新启用 stack**：它的代码只作参考；`/stack` 与 `/flywheel` 不并存。
- **/team /slop /relay 不回归**：保持归档。
- **迁移不丢**：503 条 imported facts 来自 notes.md 与 docs 索引，T9.1 中映射为 `origin=authored`；会话自动提取才是 `observed`。不可重导覆盖。

## 4. 参考位置

- 审校提示词与流程：`recycle-bin/dsh-stack-2026-12-01/index.js`（`captureReview`、`captureResearch`、`reviewPrompt`）
- 面板交互：`recycle-bin/dsh-stack-2026-12-01/client.js`
- 文档索引：同目录 `index.js` 的 `sources` / `syncSources`
- 现有 flywheel：`plugin/index.js` 命令与钩子、`plugin/src/{extract,curate,export}.js`、`eval/MANUAL.md`

## 5. 验收（给人看的）

1. 重启后 `/flywheel brief` 生成一份 ≤2k token 的交接包，含名片、3–5 条手册、禁项、来源与日期；
2. `/flywheel note 我们统一用 uv 管理 Python 依赖` → 经过审校后写入，notes.md 里原文可查；
3. 面板能切换 Brief / Dataset，能 forget/restore 一条记忆；
4. 训练集导出里 authored 与 observed 分开统计，datasheet 写明；
5. `node test/run.mjs --all` 全绿，常驻注入默认 0 token。

## 6. 启动提示词

> 读 `dsh-workspace/flywheel/HANDOFF-B.md` 与 `ARCHITECTURE.md` §1.5、§6、§9.2、§10、§14.6，按 T9.1–T9.8 实施。只做 Brief（交接包）与 Dataset（训练集）两条输出的分离与 stack 三价值移植；不重新启用 stack，不改 `/team`/`/slop`/`/relay`。每完成一任务更新 `.dsh-handoff/memory-flywheel/PROGRESS.md`，done 附命令输出。
