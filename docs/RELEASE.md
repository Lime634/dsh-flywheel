# 发布与回滚（RELEASE）

> 适用：`@local/dsh-flywheel` 0.3.0 / schema v5，DSH Web profile `web`（`127.0.0.1:3080`）。
> 原则：**配置层先演练，服务层后执行**；任何会中断当前会话的动作都必须由用户确认。
> 相关：[OPERATIONS.md](OPERATIONS.md)、[MIGRATION.md](MIGRATION.md)、[README.md](../README.md)。

---

## 1. 发布清单

### 1.1 预检（发布前，全部通过才继续）

| # | 检查 | 命令 | 通过标准 | 实测（2026-11-30） |
|--:|---|---|---|---|
| 1 | 环境自检 | `node scripts/doctor.mjs` | `5/5 green`（第 4 项看 detail） | 5/5，281.5 GB free，v3 库 |
| 2 | 全量测试 | `node test/run.mjs --all --no-color \| tail -3` | 全部通过 | `391/391 tests passed in 47.6s` |
| 3 | 插件已挂载 | `dsh --profile web --dump-config \| grep -c "id: flywheel"` | `1` | 1 |
| 4 | profile 有回滚备份 | `ls ~/.dsh/profiles/web/*.bak-flywheel` | 两个文件都在 | `package.json.bak-flywheel`、`cordis.patch.yml.bak-flywheel` |
| 5 | 库有冷备 | `/flywheel backup` 或 `VACUUM INTO` | 备份文件存在且 `quick_check ok` | 流程见 OPERATIONS §3 |
| 6 | 迁移/互斥状态明确 | `node scripts/doctor.mjs \| sed -n '4p'` | 要么 stack 已停用，要么 flywheel `resident=off` | 当前 stack 仍启用 → 发布后先关 resident |
| 7 | Node 版本 | `node -v` | v26.x（`node:sqlite` 内置） | v26.13.1 |
| 8 | schema 版本 | `/flywheel status`（看 `schema v5`） | `schema v5` | v5（v4 库首次打开自动迁移，503 行转 C/reference） |
| 9 | 人工验收已知 | `eval/MANUAL.md` | 明确"是否本次做"（需重启） | 待做 |

> `dsh` 不在 PATH 时：`export PATH="/home/lime/.npm/_npx/1e7f6d9597241db0/node_modules/.bin:$PATH"`。

### 1.2 发布（按形态选一种）

**A. 只改配置（profile 已挂载，插件代码未变）**

```bash
cd ~/.dsh/profiles/web
cp -a cordis.patch.yml cordis.patch.yml.bak-flywheel-$(date +%Y%m%d-%H%M%S)
# 编辑 cordis.patch.yml（如 disabled / config）
dsh --profile web --dump-config | grep -c "id: flywheel"     # 必须仍为 1
```

**B. 更新插件代码（`link:` 就地生效）**

```bash
cd /home/lime/文档/deepseek-harness/default-workspace/dsh-workspace/flywheel
node test/run.mjs --all --no-color | tail -3                  # 先全绿
# 替换 plugin/ 文件；只有 package.json 依赖变化才需要：
cd ~/.dsh/profiles/web && pnpm install
```

**C. 首次安装 / 换机器**

按 [OPERATIONS.md](OPERATIONS.md) §1 的备份 → `link:` 依赖 → insert 行 → `pnpm install` → `dump-config` 验证。

### 1.3 验证（重启前后各一轮）

重启前（进程外，不中断会话）：

```bash
node scripts/doctor.mjs
node test/run.mjs --all --no-color | tail -3
dsh --profile web --dump-config | grep -A3 "id: flywheel"
```

重启后（用户确认后，进程内）：

```text
/flywheel status
/flywheel doctor
/flywheel recall 编译
/flywheel panel
/flywheel curate --state
```

客户端 bundle 是否装载（判据：**HTTP 200 + 内容含"记忆飞轮"**；staging 实测 200 / 47574 B）：

```bash
curl -s -o /tmp/fw-client.js -w '%{http_code} %{size_download}\n' \
  'http://127.0.0.1:3080/plugins/??@local/dsh-flywheel/client.js'
grep -c '记忆飞轮' /tmp/fw-client.js        # ≥ 1
```

浏览器 DevTools Console 辅助确认：

```js
performance.getEntriesByType('resource').filter(e => e.name.includes('@local/dsh-flywheel')).length  // 1
```

> 404 的最常见原因不是插件坏，而是**服务启动早于 profile 注册**——先看 `systemctl --user show dsh-web -p ActiveEnterTimestamp` 与插件注册时间，必要时按 §3 重启；或先按 §2.5 起 staging 验证。

### 1.4 回滚（配置层，见 §2 实测）

```bash
cd ~/.dsh/profiles/web
cp -a package.json.bak-flywheel     package.json
cp -a cordis.patch.yml.bak-flywheel cordis.patch.yml
pnpm install
dsh --profile web --dump-config | grep -c "id: flywheel"     # 0
node scripts/doctor.mjs                                       # 仍应可用（不依赖插件）
```

数据层说明：v3 库被旧代码打开会 `schema_too_new` 降级为 no-op，不会写坏；要回到旧库只能恢复升级前的备份（会丢升级后的事件）。

---

## 2. 实测演练记录（配置层回滚 R1/R2 + staging 装载 R3，2026-11-30）

### 2.1 演练口径（为什么这样做）

- **不重启 `dsh-web`**：重启会结束当前 agent 会话，且自动化进程不能重启正在服务自己的服务。
- **不改 `~/.dsh`**：本次演练禁止写 `~/.dsh`（只读参考）。因此配置层演练在**隔离副本**上做：把 profile 的 `package.json` + `cordis.patch.yml` 复制到 `$T/profiles/web`，`node_modules` 用符号链接指回真实目录（只读），再以 `DSH_HOME=$T` 运行 `dsh --profile web --dump-config`。
- 装载层演练另起一个 **staging 实例**（`$STAGE=/tmp/fw-staging`，端口 3097），复制整个 profile 并绝对化 `@local/*` 软链，验证"插件真的 apply、DB 真的建、客户端 bundle 真的 200"；线上 3080 全程不动（见 §2.5）。
- 验证目标：**坏掉的配置层会让 dump-config 立即失败，还原后立即恢复**；**新装/更新后客户端插件能被真实服务装载并 200**。这两点构成"回滚 5 分钟内完成"的发布前证据。

等价的生产命令（会写 `~/.dsh`，**执行前需用户确认**，见 §3）：

```bash
cp ~/.dsh/profiles/web/cordis.patch.yml ~/.dsh/profiles/web/cordis.patch.yml.bak
# 改坏/改配置 …
dsh --profile web --dump-config        # 失败
cp ~/.dsh/profiles/web/cordis.patch.yml.bak ~/.dsh/profiles/web/cordis.patch.yml
dsh --profile web --dump-config        # 成功
```

### 2.2 演练环境

| 项 | 值 |
|---|---|
| 时间 | 2026-11-30 23:02 (+08:00)（R2；R1 为同时段前一轮） |
| 主机 / Node | 本机 / v26.13.1；sqlite 3.54.1 |
| profile 源 | `~/.dsh/profiles/web/{package.json,cordis.patch.yml}`（只读复制，6966 B） |
| 沙箱 | `DSH_HOME=<mktemp -d>`，profile 副本 + `node_modules` 只读符号链接 |
| 线上库 / 服务 | **未触碰**：`dsh-web.service` 保持 active，`~/.dsh` 无写入 |
| 变坏方式 | 在副本 `cordis.patch.yml` 末尾追加非法 YAML：`- insert: [` |

### 2.3 四条命令与实测耗时

| # | 动作 | 命令（沙箱内） | 实测耗时 | 结果 |
|--:|---|---|---:|---|
| C1 | 备份 | `cp ~/.dsh/profiles/web/cordis.patch.yml $T/cordis.patch.yml.bak-flywheel` | **3 ms** | 备份 6966 B |
| C2 | 改坏 | `printf '\n# drill broken\n- insert: [\n' >> $T/profiles/web/cordis.patch.yml` | **1 ms** | 副本损坏 |
| C3 | 验证失败 | `DSH_HOME=$T dsh --profile web --dump-config` | **83 ms** | **exit 1**，`Error: dsh: failed to parse overlay …/cordis.patch.yml: YAMLException: unexpected end of the stream within a flow collection (202:1)` |
| C4a | 还原 | `cp $T/cordis.patch.yml.bak-flywheel $T/profiles/web/cordis.patch.yml` | **2 ms** | 与备份 `cmp` 逐字节一致 |
| C4b | 验证恢复 | `DSH_HOME=$T dsh --profile web --dump-config \| grep -c "id: flywheel"` | **107 ms** | **exit 0**，计数 **1** |

- **配置层回滚合计 ≈ 196 ms**（C1→C4b），远低于 5 分钟门限；
- 第二次独立演练（23:02）耗时 3 / 1 / 83 / 2 / 107 ms；前一轮为 2 / 1 / 82 / 2 / 105 ms，量级稳定；
- 演练脚本（可复跑）：

```bash
export PATH="/home/lime/.npm/_npx/1e7f6d9597241db0/node_modules/.bin:$PATH"
T=$(mktemp -d); mkdir -p "$T/profiles/web"
cp ~/.dsh/profiles/web/package.json     "$T/profiles/web/"
cp ~/.dsh/profiles/web/cordis.patch.yml "$T/profiles/web/"
ln -s ~/.dsh/profiles/web/node_modules  "$T/profiles/web/node_modules"

ms(){ date +%s%3N; }
a=$(ms); cp ~/.dsh/profiles/web/cordis.patch.yml "$T/cordis.patch.yml.bak-flywheel"; b=$(ms); echo "C1 backup=$((b-a))ms"
a=$(ms); printf '\n# drill broken\n- insert: [\n' >> "$T/profiles/web/cordis.patch.yml"; b=$(ms); echo "C2 break=$((b-a))ms"
a=$(ms); DSH_HOME="$T" dsh --profile web --dump-config >/dev/null 2>"$T/e"; rc=$?; b=$(ms); echo "C3 fail=$((b-a))ms exit=$rc"; grep -m1 'Error:' "$T/e"
a=$(ms); cp "$T/cordis.patch.yml.bak-flywheel" "$T/profiles/web/cordis.patch.yml"; b=$(ms); echo "C4a restore=$((b-a))ms"
a=$(ms); DSH_HOME="$T" dsh --profile web --dump-config 2>/dev/null | grep -c "id: flywheel"; b=$(ms); echo "C4b ok=$((b-a))ms"
rm -rf "$T"
```

### 2.4 结论与边界

- ✅ 配置层：坏一层 YAML → 启动期 dump 立即失败（fail-fast），还原后立即恢复；不需要碰数据库、不需要重启服务即可验证。
- ✅ 不破坏线上：配置层演练全程 `~/.dsh` 只读、`dsh-web` 未重启；演练后 `cordis.patch.yml` sha 未变（`c50f73b2b1bea89a…`）。
- ⚠️ 配置层演练**不覆盖**服务装载、DB 自动迁移、client bundle；这些由 §2.5 的 staging 实例覆盖。真实线上重启仍需用户确认（§3）。

### 2.5 装载演练 R3：staging 实例（真实服务，不动线上）

目的：在**不碰线上 3080** 的前提下，验证"服务启动 → 插件 apply → DB 创建/迁移 → 客户端 bundle 由服务端编出并返回 200"整条链路。

```bash
# 1) 建 staging 家目录并复制 profile（约 77 MB，实测 1–2 s）
STAGE=/tmp/fw-staging; mkdir -p "$STAGE/profiles"
cp -a ~/.dsh/profiles/web "$STAGE/profiles/web"

# 2) 关键坑：profile 里 @local/* 是相对软链（../../../../../文档/...），复制到 /tmp 会断链
cd "$STAGE/profiles/web/node_modules/@local"
for l in *; do ln -sfn "$(realpath ~/.dsh/profiles/web/node_modules/@local/$l)" "$l"; done

# 3) 冷启动（端口 3097，不碰 3080；约 30–35 s 打印 URL）
DSH_HOME="$STAGE" dsh web --port 3097 --no-open

# 4) 插件真的挂上：库由插件启动时创建/迁移（schema v5）
ls -l "$STAGE/.dsh-flywheel/flywheel.db"     # 实测 282624 B（另有 -wal）

# 5) 客户端 bundle 真的被服务端编出（200 + 内容核对）
#    <token> 取启动日志里打印的 URL 参数（dsh web: http://127.0.0.1:3097/?token=…）
curl -sL -c /tmp/fw.jar "http://127.0.0.1:3097/?token=<token>" -o /tmp/fw-index.html      # 200
grep -o 'plugins/??[^"]*' /tmp/fw-index.html | grep flywheel                              # 含 @local/dsh-flywheel/client.js
curl -s -b /tmp/fw.jar -o /tmp/fw-only.js -w '%{http_code} %{size_download}\n' \
  "http://127.0.0.1:3097/plugins/??@local/dsh-flywheel/client.js&rev=ca95a4f308be"
#   实测：200 47574，且 grep -c 记忆飞轮 /tmp/fw-only.js = 1

# 6) 终止 staging，确认线上未动
fuser -k 3097/tcp
curl -fsS http://127.0.0.1:3080/ >/dev/null && echo live-3080-still-ok
```

实测结果：

| 项 | 结果 |
|---|---|
| profile 复制 + `@local/*` 绝对化 | 约 **1–2 s**（77 MB） |
| staging 冷启动到打印 `dsh web: http://127.0.0.1:3097/?token=…` | 约 **30–35 s** |
| 插件装载 | 日志 **0 个 import/apply 错误**；`$STAGE/.dsh-flywheel/flywheel.db` 由插件创建（282624 B + WAL，schema v3——T9 前实测，现为 v4） |
| client bundle | HTTP **200**，**47574 B**，含中文串"记忆飞轮"（`grep -c` = 1），bundle 请求 **即时** |
| 线上影响 | 全程未触碰 3080；staging 以 `fuser -k 3097/tcp` 终止，未写 `~/.dsh` |

**演练中发现并修复的真实 bug**：首次启动时 Cordis 报 `cannot set property "flywheel" without provide`——插件在 `apply()` 末尾直接写 `ctx.flywheel = …`，而 Cordis 要求先声明 provision。修复：改为 `ctx.provide('flywheel', api)`（stub ctx 无 `provide` 时回落到普通赋值，保住测试替身），见 `plugin/index.js` 末尾。修复后二次启动干净，`node test/run.mjs --all` **277/277**。

> 这条演练同时推翻了 m5 报告里"客户端 bundle 只能 404、无法验证"的结论：**404 只是线上服务启动早于 profile 注册**；服务在注册之后启动时，bundle 正常 200。因此线上只需一次用户确认后的重启（§3），无需改动客户端代码。

---

## 3. 服务层重启（**需用户确认，会中断当前会话**）

### 3.1 影响说明（先说清楚）

- `systemctl --user restart dsh-web` 会结束当前 DSH Web 进程：**正在进行的 agent 会话会断开**，浏览器页面需要刷新；
- 插件与客户端 bundle 只在启动时枚举，不重启则 `/flywheel` 与右栏面板都不会出现；
- 服务重启不会自动迁移 DB——迁移发生在插件首次 `openDb`（`migrate:true`），即重启后第一次装载；
- 本阶段**不自动执行**此步；由用户确认后人工执行，并填写 §3.4 计时表。

### 3.2 操作步骤

```bash
# 0) 先保存当前会话进度（可选但推荐）到 .dsh-handoff/
# 1) 确认配置与备份
cd ~/.dsh/profiles/web && ls -la *.bak-flywheel
dsh --profile web --dump-config | grep -c "id: flywheel"          # 1

# 2) 记录重启前状态
systemctl --user show dsh-web -p ActiveEnterTimestamp -p MainPID --no-pager
ss -ltnp 2>/dev/null | grep 3080 || true

# 3) 重启（用户确认后）
systemctl --user restart dsh-web.service
systemctl --user is-active dsh-web.service                        # active
```

### 3.3 验证命令

```bash
# 进程与端口
systemctl --user status dsh-web --no-pager | head -5
curl -fsS http://127.0.0.1:3080/ >/dev/null && echo web-ok       # 期望 web-ok

# 插件装载（日志）
journalctl --user -u dsh-web -n 50 --no-pager | grep -i flywheel
#   期望：无 "disabled — database unavailable"、无 "failed to parse"
#   允许：warn 级 capture/injection 偶发（不阻塞 agent loop）

# 客户端 bundle（判据：200 + 含"记忆飞轮"；staging 实测 200 47574）
curl -s -o /tmp/fw-client.js -w '%{http_code} %{size_download}\n' \
  'http://127.0.0.1:3080/plugins/??@local/dsh-flywheel/client.js'
grep -c '记忆飞轮' /tmp/fw-client.js        # ≥ 1
```

进程内（Web 聊天里）：

```text
/flywheel status      # db v3、events 计数、profile 槽/ token
/flywheel doctor      # 5/5（第 4 项按迁移状态）
/flywheel recall 编译
/flywheel panel       # 刷新 <cwd>/.dsh-flywheel/panel.json
```

浏览器侧：右栏出现「记忆飞轮 / Flywheel」，7 个视图（概览/Brief/Dataset/画像/检索/最近召回/设置）可切换，概览无报错。完整 14 项见 `eval/MANUAL.md`。

### 3.4 计时表模板（目标：5 分钟内）

| 步骤 | 计划 | 实际 | 计时开始 | 结束 | 备注 |
|---|---:|---:|---|---|---|
| 0 保存进度 + 记录重启前状态 | 30 s | | | | `MainPID`/`ActiveEnterTimestamp` |
| 1 `dump-config` 预检（=1） | 5 s | | | | |
| 2 `systemctl --user restart` | 20 s | | | | 用户已确认 |
| 3 `is-active` + `curl 3080` | 20 s | | | | 期望 active + web-ok |
| 4 `journalctl` 查 flywheel | 30 s | | | | 无 disabled/parse error |
| 5 浏览器刷新 + 面板出现 | 60 s | | | | 5 视图可切 |
| 6 `/flywheel status` + `recall` | 60 s | | | | 零模型 |
| 7 （迁移前）确认 `recall.resident.enabled=false`（T9.6 出厂默认） | 15 s | | | | 防双注入 |
| 8 `eval/MANUAL.md` 14 项 | 150 s | | | | G6 人工门 |
| **合计** | **≤ 5 min** | | | | 超时即按 §3.5 回滚 |

### 3.5 重启失败时的回滚（服务层）

1. `journalctl --user -u dsh-web -n 200 --no-pager` 找第一条错误（常见：profile YAML 解析错、`link:` 路径不存在、`pnpm install` 未跑）；
2. 恢复备份的两个 profile 文件 → `dsh --profile web --dump-config` 应成功；
3. 再 `systemctl --user restart dsh-web.service`；
4. 仍失败：临时移除 `id: flywheel` 的 insert，重启恢复服务，再单独排查插件（服务优先）。

---

## 4. 发布记录（变更留痕）

| 日期 | 版本 | 变更 | 验证 | 回滚点 |
|---|---|---|---|---|
| 2026-12-01 | 0.3.0 / schema v5 | T10：数据质量三态（A/B/C/D + usage/role）、503 条迁移索引降级 C/reference（不删、可检索）、`notes.md` 4 条真笔记导入 A、docs sources 默认提正文段落、Brief 只取 A/B 且禁项优先/标题 0 条、Dataset 8 级流水线 + 近重 0.8 + role 门 + 配额 + datasheet 统计、面板质量摘要与过滤 | `node test/run.mjs --all` **391/391**；线上库只读副本 v4→v5：503 行全部 C/reference、4 条 notes A、Brief **728 tok / 0 标题 / hash `7ffb1e1da703e53b`**、Dataset 470 行（A 4 + B 466，heading 0，avg_len 1354.6）、`stack_non_c=0`；未重启线上服务 | `.dsh-handoff/memory-flywheel/T10-CONTRACT.md`、`.dsh-handoff/memory-flywheel/accept-t10/` |
| 2026-12-01 | 0.2.0 / schema v4 | T9：`origin` 字段（authored/observed）、note 审校管线、`/flywheel brief`、docs sources 索引、面板 Brief/Dataset 双视图 + forget/restore/edit、Dataset 带 origin | `node test/run.mjs --all` **347/347**；线上库**只读副本**迁移 v3→v4：503 行全部 authored、brief 1983 tok/hash `51fd5801…`、dataset 921 行（authored 503 + observed 418，ratio 0.546）；未重启线上服务 | `.dsh-handoff/memory-flywheel/T9-CONTRACT.md` |
| 2026-11-30 | 0.1.0 / schema v3 | 插件注册进 `web` profile（`link:` 依赖 + insert 行），备份 `*.bak-flywheel` | `dump-config` 含 `id: flywheel`=1；`277/277`；doctor 5/5 | `package.json.bak-flywheel` + `cordis.patch.yml.bak-flywheel` |
| 2026-11-30 | 回滚演练 R1/R2 | 配置层：坏 YAML → dump 失败 → 还原 → dump 成功 | 83 ms 失败 / 107 ms 恢复；线上未触碰 | 沙箱副本（无生产影响） |
| 2026-11-30 | 装载演练 R3 | staging（3097）：插件 apply、建库 v3、client bundle 200 | 冷启动 30–35 s；bundle 200/47574 B；日志 0 apply 错误；线上 3080 未动 | staging 目录 + 进程（`fuser -k 3097/tcp`） |
| 2026-11-30 | 修复 `ctx.provide` | `ctx.flywheel = api` → `ctx.provide('flywheel', api)`（无 provide 时回落） | staging 二次启动干净；`277/277` | 上一版 `plugin/index.js` |
| 待定 | 服务层 | 重启 `dsh-web` 装载插件与面板 | `eval/MANUAL.md` 14/14 | §3.5 |

---

## 5. 发布后必做（人工）

1. 若 stack 仍启用：确认 `recall.resident.enabled=false`（T9.6 出厂默认，显式开过才需要 `/flywheel set ... false`）；
2. 执行 `eval/MANUAL.md` 14 项，结果写入清单，**14/14 才可勾 G6**；
3. 若做过 stack 迁移：按 [MIGRATION.md](MIGRATION.md) §7 的 8 项核对；
4. 失败时记录：第几项 + 控制台第一个错误 + 对应 `panel.json` / `last-recall.json` / `settings.json` 片段。
