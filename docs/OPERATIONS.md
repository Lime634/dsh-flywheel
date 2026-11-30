# Flywheel 运维手册（OPERATIONS）

> 适用：`@local/dsh-flywheel` 0.3.0，DSH Web profile `web`（`http://127.0.0.1:3080`），单机单用户；schema v5（T10 起）。
> 读者：维护这台机器 DSH 的人。所有命令都在本机执行；除"重启服务"外都不需要联网。
> 相关：[README.md](../README.md)、[MIGRATION.md](MIGRATION.md)、[RELEASE.md](RELEASE.md)、[privacy.md](privacy.md)、[panel-data.md](panel-data.md)。

---

## 1. 部署（profile 注册三步）

插件已经注册在本机 `web` profile；换机器/重装时照下面做。**任何 profile 改动前先备份**，本机既有备份命名 `*.bak-flywheel`。

### 1.1 备份

```bash
cd ~/.dsh/profiles/web
cp -a package.json        "package.json.bak-flywheel-$(date +%Y%m%d-%H%M%S)"
cp -a cordis.patch.yml    "cordis.patch.yml.bak-flywheel-$(date +%Y%m%d-%H%M%S)"
ls -la *bak-flywheel*     # 确认至少保留一对已知可用的回滚点
```

> 本机现有一对 `package.json.bak-flywheel` / `cordis.patch.yml.bak-flywheel`（注册插件前的状态），是回滚点；**不要用同名 cp 覆盖它**，用时间戳新备份。

### 1.2 加依赖（`link:` 指向仓库，不复制）

`package.json` 的 `dependencies` 增加一行（路径按实际仓库改）：

```json
"@local/dsh-flywheel": "link:/home/lime/文档/deepseek-harness/default-workspace/dsh-workspace/flywheel/plugin"
```

```bash
cd ~/.dsh/profiles/web && pnpm install
```

### 1.3 加挂载行

`cordis.patch.yml` 末尾追加（放在 stack 行之后、与现有 insert 并列）：

```yaml
# --- dsh-flywheel: 本地记忆飞轮（取代 dsh-stack；迁移完成前两者不得同时注入）---
- insert:
    - id: flywheel
      name: '@local/dsh-flywheel'
      config:
        root: .dsh-flywheel
```

`root` 是相对 `$DSH_HOME` 的路径 → 线上库为 `$DSH_HOME/.dsh-flywheel/flywheel.db`；改成绝对路径则以其为准。

### 1.4 验证挂载（不重启也能验）

```bash
dsh --profile web --dump-config | grep -A3 "id: flywheel"
dsh --profile web --dump-config | grep -c "id: flywheel"     # 期望 1
```

> 本机 `dsh` 不在默认 PATH：`export PATH="/home/lime/.npm/_npx/1e7f6d9597241db0/node_modules/.bin:$PATH"`（`which dsh` 失败时用这条）。

### 1.5 装载

插件与客户端 bundle 都只在服务启动时枚举，所以必须重启一次（**会中断当前会话，需用户确认**）：

```bash
systemctl --user restart dsh-web.service
curl -fsS http://127.0.0.1:3080/ >/dev/null && echo web-ok
journalctl --user -u dsh-web -n 50 --no-pager | grep -i flywheel
```

完全操作与计时模板见 [RELEASE.md](RELEASE.md) §3。

---

## 2. 健康检查（doctor 5 项 + 失败修复）

```bash
node scripts/doctor.mjs                 # 默认查 $DSH_HOME/flywheel
node scripts/doctor.mjs --root="$DSH_HOME/.dsh-flywheel"   # 查插件真实库目录
node scripts/doctor.mjs --json          # 机器可读（ok/checks[]）
dsh --profile web --dump-config | grep -c "id: flywheel"   # 期望 1
```

退出码：`0` = 5/5 绿；`1` = 有失败项。最后一行是 `5/5 green` 或 `<n> check(s) failed`。

| # | 检查 | 含义 | 失败时修复 |
|---|---|---|---|
| 1 | node:sqlite + FTS5 | 能建 `unicode61` 与 `trigram` 两种 FTS5 表并查询 | Node 版本 < 26 或 SQLite 未编 FTS5：换 Node 26；不要尝试装原生 sqlite 依赖 |
| 2 | 数据目录可写 + 磁盘 | 目标目录可 `mkdir/write`，剩余 ≥1 GB | 权限：`chown` 回当前用户；磁盘不足：清备份/旧导出，或 `VACUUM INTO` 换盘后删旧库 |
| 3 | 会话日志可读 | `$DSH_HOME/sessions` 可读且能枚举项目/会话目录 | 路径不存在：确认 `DSH_HOME`；权限：只读即可，不要改 DSH 日志 |
| 4 | dsh-stack 互斥 | 检测 profile 里 stack 是否仍启用 | T9.6 起常驻注入出厂默认 `false`（`inject.resident`/`recall.resident.enabled`），所以 conflict 不再等于双注入；仍建议按 [MIGRATION.md](MIGRATION.md) §6 停用 stack。**这一项通过不代表没冲突，要看 detail** |
| 5 | 数据库 | 能打开、`quick_check` ok、报 schema/大小/计数 | 打不开：看 §7-2；`quick_check` 失败：立即备份并从备份恢复（§3）；`schema_too_new`：降级或升级插件（§6） |

`/flywheel doctor` 是同一套逻辑的进程内版本（在已挂载的服务里执行，检查的是服务正在用的库路径）。

---

## 3. 备份与恢复

### 3.1 在线备份（首选）

```text
/flywheel backup                          # → $DSH_HOME/.dsh-flywheel/backup-<epoch>.db
/flywheel backup /path/to/copy.db         # 指定路径；目标已存在会报 backup_exists
```

等价于 `VACUUM INTO`：单文件、一致快照、可在服务运行时执行，不阻塞采集。

### 3.2 手工同款（命令通道不可用时）

```bash
node -e 'const{DatabaseSync}=require("node:sqlite");const h=process.env.DSH_HOME||process.env.HOME+"/.dsh";const db=new DatabaseSync(h+"/.dsh-flywheel/flywheel.db");db.exec("VACUUM INTO \x27/tmp/flywheel-backup.db\x27");db.close()'
```

校准备份：

```bash
node -e "const{DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('/tmp/flywheel-backup.db',{readOnly:true});console.log(db.prepare('PRAGMA quick_check').get());console.log(db.prepare('PRAGMA user_version').get());db.close()"
```

期望 `{ quick_check: 'ok' }` 与 `user_version: 3`。

### 3.3 导出 / 导入（跨机器、审计）

```text
/flywheel export /path/flywheel.jsonl
```

格式 `flywheel-jsonl/1`：header + `session_meta` + `raw_event_ref` + `fact` + `utterance` + `observation` + `profile_slot` + `episode` + `procedure`，每条都带 `source_ref`。导入没有命令入口，用 API：

```bash
cd /home/lime/文档/deepseek-harness/default-workspace/dsh-workspace/flywheel
node --input-type=module -e "import {openDb} from './plugin/src/db.js'; import {importJsonl} from './plugin/src/maintenance.js'; import {readFileSync} from 'node:fs'; const db=openDb('/tmp/restored.db'); console.log(importJsonl(db, readFileSync('/path/flywheel.jsonl','utf8'))); db.close()"
```

（`importJsonl` 会 `INSERT OR REPLACE`，可重复导入；返回各类型计数。）

### 3.4 恢复步骤

1. 停写入：用户确认后 `systemctl --user stop dsh-web.service`（会中断当前会话；不要在服务运行时直接替换主库文件）；
2. 备份坏库（保留现场）：`cp flywheel.db flywheel.db.broken-$(date +%s)`；
3. 把校验过的备份复制为 `flywheel.db`（同目录，权限 600）；
4. 删除残留 `flywheel.db-wal` / `flywheel.db-shm`（若存在，必须一起换，否则 WAL 会回放旧页）；
5. 启动服务，`/flywheel status` 与 `node scripts/doctor.mjs --root=…` 双确认；
6. 需要时用 `/flywheel export` 与评测集做一次抽查（命中/弃答是否正常）。

> 恢复会丢失"备份之后"的新事件；这些事件对应的原始会话日志还在 `$DSH_HOME/sessions`，可让 capture 重新看到（重放）后由 curate heal，但不会自动发生。

---

## 4. TTL 与容量

### 4.1 TTL 现状（重要）

- `privacy.ttlDays`（默认 365，校验 1–36500）与 `capture.ttlDays`（365）**只是配置**；
- **当前没有自动清理执行器**：到期数据不会自己消失，需手动 purge；
- 计划行为：到期后删派生文本/标签，事实按双时态关闭（`status='expired'`），指针只留计数；
- 关闭自动清理：把 TTL 设为 36500（100 年）。

手动清理：

```text
/flywheel purge --session <session_id>    # 删一个会话的派生数据
/flywheel purge --all                     # 清空记忆表，保留库文件
```

purge 后如需回收磁盘，执行 `VACUUM`（API：`maintenance.vacuum(db)`）；`purge --all` 不会自动 VACUUM。

### 4.2 容量阈值与策略

| 规模 | 策略 | 依据 |
|---|---|---|
| 事实 < 10 万 | FTS 预筛 + JS 重排；默认配置即可 | 10 万行 p95 33 ms |
| 10 万–50 万 | 必须 df 剪枝（默认 `dfPruneRatio=0.05`）+ 180 天时间窗（`recall.windowDays`） | 30 万行 p95 83.7 ms，高频词 123–132 ms |
| 事实 > 50 万 | 需要 `sqlite-vec`/HNSW 或按月分区；当前版本不建议超 50 万 | ARCHITECTURE §7.3 |
| 事件 > 100 万 | 计划按月分区 `raw_event_ref_YYYYMM`；当前未实现 | 每行约 356 B |
| 库 > 2 GB | 冷数据归档 `cold.db`（只读 attach） | 单文件备份/导出 |

日常体检：

```text
/flywheel status      # db 大小 KB、schema、events/facts/utterances
```

磁盘水位 < 1 GB 时 doctor 会 FAIL；先删旧 `backup-*.db` 与导出文件，再考虑 purge。

---

## 5. 日志与告警

| 来源 | 看什么 | 命令 |
|---|---|---|
| systemd | 启动/挂载/降级/异常 | `journalctl --user -u dsh-web -n 200 --no-pager \| grep -i flywheel` |
| 插件日志 | `flywheel: capture handler error` / `resident injection failed` / `profile compile failed` / `disabled — database unavailable` | 同上（warn 级别，不抛给 agent loop） |
| DB 计数器 | `meta` 里的 `events_captured`、`observations_created`、`utterances_created`、`facts_created` | `/flywheel status` |
| 死信 | `dead_job` 表：连续 3 次失败的事件批次（只存指针） | `SELECT id,kind,attempts,last_error FROM dead_job` |
| 召回日志 | `recall_log`：ts/session/query/channel/hits/latency_ms | 面板"最近召回"或 SQL |
| 慢查询 | §14.5 计划写 `meta.slow_queries`；当前未实现 | — |

告警建议（人工阈值）：

- `dead_job` 非空 → 先看 `last_error`（常见：磁盘满、库只读）；
- 7 天平均注入 > 300 token/轮 → 按 §10.3 自动降级为"仅工具通道"（**门禁逻辑尚未实现**；出厂默认已是 off，只有显式 `/flywheel set recall.resident.enabled true` 才会注入，需要时再手动关）；
- `profile_slot.tokens` 逼近 200 → 检查 constraints 是否塞了长句；
- 同一实体短时间大量新事实 → 疑似投毒，先 `/flywheel recall` 抽查来源，再隔离/删除。

OTel/远程遥测：**默认关闭且未接**；本项目不联网。

---

## 6. 升级与降级

### 6.1 schema 版本策略

- 版本号在 `PRAGMA user_version`；当前 `SCHEMA_VERSION = 3`（`plugin/src/migrations.js`）；
- 迁移按版本顺序执行，每个迁移一个事务；失败回滚且**不推进** `user_version`；
- 迁移前的旧库可被新代码打开并自动升级（`openDb` 默认 `migrate:true`）；
- **新库被旧代码打开**会抛 `schema_too_new` 并降级为 no-op（不会写坏库）。

| 版本 | 名称 | 变更 |
|---|---|---|
| 1 | core-schema | 全部表 + 索引 + 4 个 FTS5 虚表 |
| 2 | curation-retry-bookkeeping | `curation_job.last_error`、`recall_log.latency_ms`、`dead_job` 表 |
| 3 | fact-retraction-source | `fact.retracted_ref` + 索引 |

### 6.2 升级步骤

1. `/flywheel backup` 或 `VACUUM INTO` 冷备（**必须**）；
2. 替换 `plugin/`（`link:` 直接生效，无需 pnpm install；改了 `package.json` 依赖才需 install）；
3. `node test/run.mjs --all --no-color` 全绿；
4. `dsh --profile web --dump-config | grep -c "id: flywheel"` = 1；
5. 用户确认后重启服务；首次打开会自动迁移到 v3；
6. `/flywheel doctor` 5/5 + `node scripts/doctor.mjs --root="$DSH_HOME/.dsh-flywheel"`。

### 6.3 降级/回滚（插件层面）

```bash
cd ~/.dsh/profiles/web
cp -a package.json.bak-flywheel       package.json
cp -a cordis.patch.yml.bak-flywheel   cordis.patch.yml
pnpm install
dsh --profile web --dump-config | grep -c "id: flywheel"   # 期望 0
```

- 这是**配置层**回滚：恢复备份的两个文件即回到"未装 flywheel"。
- **数据层**：旧代码打不开 v3 库（`schema_too_new`）。要么保留新代码只卸挂载，要么把升级前的备份复制回 `flywheel.db`（会丢升级后的事件）。
- 回滚演练的实测记录与耗时见 [RELEASE.md](RELEASE.md) §2。

### 6.4 回滚到 dsh-stack

见 [MIGRATION.md](MIGRATION.md) §8：恢复 profile 的 stack 行、恢复 flywheel 备份前状态、确认无 flywheel 注入后方可删除/停用 flywheel 行。

---

## 7. 故障排查表（症状 → 诊断 → 处置）

| # | 症状 | 诊断 | 处置 |
|---|---|---|---|
| 1 | `dsh: command not found` | `dsh` 不在 PATH（本机装在 npx 缓存） | `export PATH="/home/lime/.npm/_npx/1e7f6d9597241db0/node_modules/.bin:$PATH"`；或 `which dsh` 找到后加进 shell rc |
| 2 | `/flywheel` 未知命令 / 右栏没有"记忆飞轮" | 服务启动早于插件注册，或插件加载失败 | 看 `journalctl --user -u dsh-web -n 100 \| grep -i flywheel`；`dump-config` 有 `id: flywheel` 则重启服务（RELEASE §3）；仍无则查 profile 的 `link:` 路径与 `pnpm install` |
| 3 | 面板白屏 / 读不到数据 | `panel.json` 不存在、路径不对、JSON 坏 | 在会话工作区 `ls .dsh-flywheel/`；跑 `/flywheel panel` 重建；坏 JSON 看 Host 是否被中途杀掉（当前直写，无 tmp+rename）；清空文件后重新投影 |
| 4 | 面板搜索没结果 | `panel.recent` 为空，或输入词不在最近 20 条事实里 | `/flywheel recall <词>` 先确认库里有命中；`/flywheel status` 看 facts 是否为 0；为 0 则先聊几轮触发采集 + `/flywheel curate` |
| 5 | `/flywheel recall` 不自动开面板 | `last-recall.json.at` 超过 10 秒、`ui:"none"`、`query`/`hits` 为空 | 重新执行 recall（10 秒内）；确认 `command/executed` 的 name 是 `flywheel` 且 result.kind=success |
| 6 | 设置开关保存失败 | Host 没挂 `commands` Remote，或未来路径不可写 | 面板会显示"设置通道不可用…"并回滚，不假装成功；用 `/flywheel set <key> <true\|false>` 直接写 DB meta |
| 7 | `database unavailable (degraded to no-op)` | 库打不开：权限/磁盘/损坏/`schema_too_new` | 看 journal 第一条 warn；`node scripts/doctor.mjs --root=…` 第 5 项；磁盘满先清备份；损坏按 §3.4 恢复；`schema_too_new` 见 §6.3 |
| 8 | `quick_check` 失败 | 文件损坏（断电/磁盘错误/并发写） | 立刻备份现场 → 从最近 `backup-*.db` 恢复 → 删 `-wal/-shm` → 重启；事后查 dmesg/磁盘健康 |
| 9 | 采集不增长（events=0） | `capture.enabled=false`、hook 未挂、插件降级 | `/flywheel status` 看 capture queue；`journal` 搜 capture handler error；确认 `DSH_HOME/sessions` 有内容（doctor 第 3 项） |
| 10 | 事实很多但召不回 | 查询词被 df 剪枝（>5% 不单查）、超出 180 天窗、或主语不在 card 里 | 换更具体的词；`/flywheel recall` 用 `deep`（工具 `memory_recall deep=true`）走原文；检查 `recall.windowDays` |
| 11 | 事实重复/冲突越积越多 | 同 (subject,predicate) 反复写入、来源优先级不同 | 属正常双时态；`contested` 是设计行为。可用 `/flywheel recall` 看冲突标记；清理走 purge 单会话或人工合并 |
| 12 | 注入 token 超预算 | 画像槽内容过长（constraints 塞长句） | `profile_slot` 按预算淘汰；删/改对应事实后 `/flywheel curate` 重编译；面板"画像"页看 `tokens/budget` |
| 13 | 双注入（stack + flywheel 都注入） | 迁移未完成且有人显式开了 flywheel resident | `/flywheel set recall.resident.enabled false`（T9.6 起出厂即 false）；按 MIGRATION §6 停用 stack；doctor 第 4 项必须显示 `not enabled` 或明确 `resident=off` |
| 14 | 备份报 `backup_exists` | 目标路径已存在（VACUUM INTO 不覆盖） | 换文件名或先移走旧备份；不要删正在用的库 |
| 15 | 迁移后条数对不上 | 上次导入只跑了一半/stack 库被改过 | 重跑 `node scripts/import-stack.mjs`（幂等，重复导入 0）；核对 `baseline/stack.json` rows=503 与 `SELECT COUNT(*) FROM memory WHERE hidden=0` |
| 16 | 服务重启后会话丢了 | 重启会结束当前 agent 会话，这是预期 | 重启前保存进度到 `.dsh-handoff/`；重启后从会话列表恢复 |

---

## 8. 常用命令速查

```bash
# 部署/挂载
dsh --profile web --dump-config | grep -c "id: flywheel"        # 1

# 健康
node scripts/doctor.mjs
node scripts/doctor.mjs --root="$DSH_HOME/.dsh-flywheel"
node test/run.mjs --all --no-color | tail -3

# 备份/验证/恢复
/flywheel backup /tmp/fw-backup.db
node -e "const{DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('/tmp/fw-backup.db',{readOnly:true});console.log(db.prepare('PRAGMA quick_check').get());db.close()"

# 日志
journalctl --user -u dsh-web -n 100 --no-pager | grep -i flywheel
systemctl --user status dsh-web --no-pager | head -5

# 升级/降级
cp -a ~/.dsh/profiles/web/cordis.patch.yml ~/.dsh/profiles/web/cordis.patch.yml.bak-$(date +%s)
# 回滚：cp -a ~/.dsh/profiles/web/cordis.patch.yml.bak-flywheel ~/.dsh/profiles/web/cordis.patch.yml
```
