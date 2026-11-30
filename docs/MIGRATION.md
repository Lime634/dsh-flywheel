# 从 dsh-stack 迁移到 Flywheel（MIGRATION）

> 目标：把被取代的 `dsh-stack`（`.dsh-stack/memory.db`，503 条记忆）迁入 Flywheel，验证条数与溯源，**关掉旧注入**，并保留可回滚路径。
> 依据：ARCHITECTURE §14.6；脚本 `scripts/import-stack.mjs`（T6.3）、互斥检测 `plugin/src/doctor.js::checkStackConflict`（T6.4）。
> 关系：**取代，不是并存**。迁移完成前两者不得同时注入。

---

## 0. 一页结论

| 项 | 值 |
|---|---|
| 源库 | `<workspace>/.dsh-stack/memory.db`（`findStackDb` 会在工作区/家目录的几种布局里选 `memory` 行数最多的） |
| 源行数 | **503**（`SELECT COUNT(*) FROM memory WHERE hidden=0`；`baseline/stack.json` 记录 rows=503） |
| 目标库 | `$DSH_HOME/.dsh-flywheel/flywheel.db`（`--to` 可改） |
| 映射 | `memory` → `fact(subject='stack:<source_path>:<line>', predicate='note', object=text, source_kind='doc', trust='T2', confidence=reliability)`；文本含"触发/playbook/步骤"的行同时 → `procedure` |
| 溯源 | 每条事实 `source_ref = f:<dataDir>/import-stack.md#L<n>`（快照文件不可变） |
| 幂等 | 事实 id 由源 id 派生（`fs_<sha256>`），重跑 `imported=0` |
| 已交付证据 | PROGRESS T6.3：`503/503 行迁入、procedures 5、provenance import-stack.md#L<n>、重跑 imported=0` |
| 本机现状 | **迁移尚未落到线上库**：doctor 第 4 项仍报 stack enabled，线上 `facts=0`。按本文件执行（脚本幂等，可安全重跑） |

> 注意：`import-stack.mjs` 运行时会**打开目标库**（不存在则建库，旧库则自动迁移到 schema v4），并确保 `$DSH_HOME/.dsh-flywheel/` 目录存在。dry-run 只跳过「写 import-stack.md + 插入事实」，仍会打开目标库——所以先备份。

---

## 1. 迁移前检查

```bash
cd /home/lime/文档/deepseek-harness/default-workspace/dsh-workspace/flywheel

# 1) 插件与 profile 正常
export PATH="/home/lime/.npm/_npx/1e7f6d9597241db0/node_modules/.bin:$PATH"
dsh --profile web --dump-config | grep -c "id: flywheel"        # 1

# 2) 环境健康（第 4 项 detail 会说明 stack 仍启用）
node scripts/doctor.mjs

# 3) 源库行数（503）
node -e 'const{DatabaseSync}=require("node:sqlite");const p="/home/lime/文档/deepseek-harness/default-workspace/dsh-workspace/.dsh-stack/memory.db";const db=new DatabaseSync(p,{readOnly:true});console.log(db.prepare("SELECT COUNT(*) AS n FROM memory WHERE hidden=0").get());db.close()'

# 4) 备份目标库（即使为空也备）
/flywheel backup /tmp/flywheel-before-stack-import.db    # 服务已装载时
# 未装载时用 VACUUM INTO 或直接 cp（先确认服务没在写）
```

另：确认 `$DSH_HOME/.dsh-flywheel/import-stack.md` 若已存在，重跑会**覆盖**它；需要保留旧快照先复制。

---

## 2. dry-run（不写库）

```bash
node scripts/import-stack.mjs --dry-run
```

输出形如：

```
import-stack: 503 stack rows from /home/lime/文档/deepseek-harness/default-workspace/dsh-workspace/.dsh-stack/memory.db
  imported=0 skipped=0 procedures=5
  facts 0 → 0; provenance /home/lime/.dsh/.dsh-flywheel/import-stack.md
  (dry run: nothing written)
```

核对：`stackRows` 应为 **503**；`procedures` 本次为 **5**（取决于 notes 的 playbook 行）；`imported=0` 且 `factsBefore==factsAfter`。

`--json` 可拿到结构化结果，便于脚本比对：

```bash
node scripts/import-stack.mjs --dry-run --json
```

---

## 3. 真跑

```bash
node scripts/import-stack.mjs
```

输出形如：

```
import-stack: 503 stack rows from …/.dsh-stack/memory.db
  imported=503 skipped=0 procedures=5
  facts 0 → 503; provenance /home/lime/.dsh/.dsh-flywheel/import-stack.md
```

再次执行应为 `imported=0 skipped=503`（幂等）。若 `imported` 不足 503，先不要停用 stack，查 §7 常见问题。

---

## 4. 核对 503 行（SQL + 溯源）

```bash
node -e '
const {DatabaseSync}=require("node:sqlite")
const db=new DatabaseSync(process.env.HOME+"/.dsh/.dsh-flywheel/flywheel.db",{readOnly:true})
const q=(sql)=>db.prepare(sql).get()
console.log("stack facts   ", q("SELECT COUNT(*) n FROM fact WHERE domain LIKE \x27stack:%\x27"))
console.log("procedures    ", q("SELECT COUNT(*) n FROM procedure"))
console.log("missing prov  ", q("SELECT COUNT(*) n FROM fact WHERE domain LIKE \x27stack:%\x27 AND source_ref NOT LIKE \x27f:%#L%\x27"))
console.log("fts indexed   ", q("SELECT COUNT(*) n FROM fts_fact_seg"))
console.log("quarantined   ", q("SELECT COUNT(*) n FROM fact WHERE quarantine=1"))
db.close()'
```

判定：

- `stack facts = 503`（与 `baseline/stack.json` rows、源库 hidden=0 行数一致）；
- `procedures = 5`（或与 dry-run 的 `procedures` 相同）；
- `missing prov = 0`（每条都有 `f:…#L<n>` 溯源，A3）；
- `fts indexed = 503`（导入同时写 `fts_fact_seg`，否则召不回）；
- `quarantined = 0`（导入的是 T2 文档，不是隔离内容）。

抽查召回：

```text
/flywheel recall 重启用 dsh-web
memory_recall(query="重启 web 服务")
```

应命中 `[doc]` 卡，带 `source_ref`（`f:…import-stack.md#L…`）与 trust `T2`。

---

## 5. 双注入互斥（迁移期间）

`dsh-stack` 与 flywheel 同时注入 = 同一段记忆每轮进两次上下文，既有预算问题也有冲突风险。互斥有**两个层次**：

### 5.1 临时（不改 profile，立即生效）

```text
/flywheel set recall.resident.enabled false
```

- 写入 DB `meta.settings.recall.resident.enabled=false`，并投影到 `settings.json`；重启后仍在；
- 效果：flywheel 暂不进常驻画像，工具召回仍可用（`memory_recall`）；
- 验证：`/flywheel set`（不带参数）输出 `recall.resident.enabled = false`；面板"设置"打开对应开关为关。

### 5.2 检测（doctor 第 4 项 / t6.4）

`checkStackConflict` 的语义是**信息性**的：`ok:true` 但带 `conflict:true` 表示"stack 仍启用，flywheel 必须 resident=off"。判据是 profile 文本里有 `id: stack` 且**没有**紧跟在 `name: '@local/dsh-stack'` 后的 `disabled: true`。

```bash
node scripts/doctor.mjs | sed -n '4p'
# stack 启用：… → flywheel must run resident=off until migration (§14.6)
# stack 停用：4. [PASS] dsh-stack exclusion — dsh-stack not enabled
```

---

## 6. 停用 stack 的两种方式

改 profile 前先备份：

```bash
cd ~/.dsh/profiles/web
cp -a cordis.patch.yml cordis.patch.yml.bak-before-stack-off-$(date +%Y%m%d-%H%M%S)
```

### 方式 A：给现有 insert 条目加 `disabled: true`（**推荐**，可逆）

把该条目改成（`disabled` 必须紧跟在 `name` 行后，doctor 的检测正则认这个顺序）：

```yaml
- insert:
    - id: stack
      name: '@local/dsh-stack'
      disabled: true
      config:
        root: .dsh-stack
```

验证：

```bash
dsh --profile web --dump-config | grep -A3 "id: stack"    # 条目仍在，disabled: true
node scripts/doctor.mjs | sed -n '4p'                     # dsh-stack not enabled（或 detail 不再要求 resident=off）
```

### 方式 B：整段删除/注释 insert（最干净，删除前确保有备份）

```yaml
# - insert:
#     - id: stack
#       name: '@local/dsh-stack'
#       config:
#         root: .dsh-stack
```

验证：

```bash
dsh --profile web --dump-config | grep -c "id: stack"     # 0
node scripts/doctor.mjs | sed -n '4p'                     # dsh-stack not enabled
```

两种方式都要：`dsh --profile web --dump-config` 仍含 `id: flywheel` 且计数=1；改完在用户确认后重启服务（RELEASE §3）。

> 停用 stack 后，flywheel 可以把 `recall.resident.enabled` 恢复为 `true`（`/flywheel set recall.resident.enabled true`）——但先完成 §7 的 8 项核对。注意 T9.6 起常驻注入**出厂默认就是 `false`**，这一步是可选的显式选择，不是迁移必需。

### 保留旧库 30 天

停用后**不要立刻删** `.dsh-stack/`：

- 至少保留 30 天或直到日常使用一周无回退；
- 回滚路径依赖它（§8）；
- 30 天后确认无回滚需求，再 `rm -rf <workspace>/.dsh-stack`（删除前再做一次 `/flywheel backup`）。

---

## 7. 迁移后核对清单（8 项）

| # | 检查 | 命令 | 通过标准 |
|--:|---|---|---|
| 1 | 条数 | SQL `COUNT(*) WHERE domain LIKE 'stack:%'` | 503 |
| 2 | 溯源完整 | SQL `source_ref NOT LIKE 'f:%#L%'` | 0 |
| 3 | FTS 已索引 | SQL `COUNT(*) FROM fts_fact_seg` | ≥503 |
| 4 | procedure | SQL `COUNT(*) FROM procedure` | 5（与 dry-run 一致） |
| 5 | 召回可命中 | `/flywheel recall 重启 web 服务` 或 `memory_recall` | 命中 `[doc]` 卡，带 source_ref/日期/T2 |
| 6 | 无隔离/无投毒 | SQL `COUNT(*) FROM fact WHERE quarantine=1` | 0 |
| 7 | 单项互斥 | `node scripts/doctor.mjs` 第 4 项 | `dsh-stack not enabled`；`dump-config` 中 `id: flywheel`=1 |
| 8 | 幂等重跑 | 再跑 `node scripts/import-stack.mjs` | `imported=0`，事实数不变 |

全部通过后（可选）：`/flywheel set recall.resident.enabled true` → 重启一次让配置生效 → 执行一次 `eval/MANUAL.md` 的 14 项面板验收（面板最终确认仍需要人）。T9.6 起默认不注入，交接内容改用 `/flywheel brief` 拉取。

---

## 8. 回滚到 dsh-stack

触发条件：迁移后召回明显变差、数据对不上、或用户要求回到旧插件。回滚是**配置层**优先：

1. **恢复 stack 的启用状态**：
   - 方式 A 回滚：删掉 `disabled: true`（或改回 `false`）；
   - 方式 B 回滚：从 `cordis.patch.yml.bak-before-stack-off-*` 恢复该 insert 段；
2. **关掉 flywheel 注入**（避免双注入）：
   - 临时：`/flywheel set recall.resident.enabled false`；
   - 彻底：从 profile 移除 `id: flywheel`（保留 `cordis.patch.yml.bak-flywheel` 以便再装）；
3. `dsh --profile web --dump-config | grep -c "id: flywheel"` → 0（彻底移除时）；
4. `dsh --profile web --dump-config | grep -c "id: stack"` → 1；
5. 用户确认后重启服务；
6. `node scripts/doctor.mjs` 4/5 项中 stack 检测应回到"enabled"，第 5 项库检查仍应 PASS；
7. 验证旧召回：在会话里执行 stack 的原有命令，确认 503 条仍在（`.dsh-stack/memory.db` 从未被写过，脚本只读它）。

> dsh-stack 的库是**只读迁移**：`import-stack.mjs` 用 `readOnly: true` 打开源库，从不修改它。所以回滚不需要"恢复源库"，只需要恢复 profile 挂载。

---

## 9. 常见问题

| 症状 | 原因 | 处理 |
|---|---|---|
| `import-stack: no readable dsh-stack database; pass --db <path>` | 找不到 `memory.db` | 显式 `--db /path/to/.dsh-stack/memory.db`；确认文件存在且可读 |
| `imported` 少于 503 | 上次已导入一部分（幂等按 id 跳过） | 看 `skipped` 是否 = 503−imported；若 `skipped` 含非 stack 事实，查 id 冲突 |
| `procedures` 不是 5 | notes 的 playbook 行数变了（源被改过） | 以 dry-run 的 `procedures` 为准；不要求固定 5，只要求与源一致 |
| 迁移后 `facts=0` | 写到了另一个库（`--to`/`DSH_HOME` 不一致） | `/flywheel status` 看 `db` 路径；用 `--to "$DSH_HOME/.dsh-flywheel/flywheel.db"` 显式指定 |
| 召回不到导入的事实 | 未写 FTS 或 df 剪枝把词剪了 | 查 `fts_fact_seg` 计数；换更长/更具体的词；用 `deep` 通道 |
| 停用 stack 后 doctor 仍报 conflict | `disabled: true` 没紧跟 `name` 行 | 按 §6 方式 A 的 YAML 顺序改；或删整段（方式 B） |
| 迁移后双注入仍发生 | 只改了 doctor 显示、没真正关 resident | `/flywheel set recall.resident.enabled false` 后再重启核对 |

---

## 10. 证据与复现

- 迁移脚本：`scripts/import-stack.mjs`（`--db`/`--to`/`--dry-run`/`--json`）；
- 基线快照：`baseline/stack.json`（rows=503，10 条查询的旧召回结果）；
- 本机证据（PROGRESS T6.3）：`503/503 行迁入、procedures 5、provenance 'import-stack.md#L<n>'、重跑 imported=0`；
- 互斥检测：`plugin/src/doctor.js::checkStackConflict`，测试 `node test/run.mjs t6.4`（1/1）。
