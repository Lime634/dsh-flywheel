# Flywheel 隐私说明（用户版）

> 适用：`@local/dsh-flywheel` 0.1.x（WP2 采集层已落地）。
> 依据：ARCHITECTURE §6.3（隐私红线）、§14.4（安全）、A2/A7（原始事件只存指针、本地优先）。
> 本文只讲"你的数据去哪了、怎么删、怎么查"，不讲实现细节。

---

## 0. 一句话

**记忆库里只放"指针 + 标签"，不放消息正文；任何可读文本进入记忆库前，必须先过打码。**
正文仍然只存在于 DSH 自己的会话日志里（那是你的文件，插件只读、不复制、不改写）。

- 插件不联网、不遥测、不调用模型（硬公理 A1/A7）。
- 所有数据只落在本机一个 SQLite 文件：`<DSH_HOME>/.dsh-flywheel/flywheel.db`（默认 `~/.dsh/` 下；可在插件配置 `root` 里改）。
- 删除是级联的：删一个会话，与它相关的标签、索引、事实一起消失（§6.3/A7）。

---

## 1. 采集哪些字段

`session/event` 钩子只读不写（绝不 `session.append`、绝不修改事件）。落库内容分四类：

| 表 | 字段 | 说明 |
|---|---|---|
| `raw_event_ref` | `session_id`, `seq`, `type`, `time`, `turn` | **原始事件只存指针**：哪条事件在何时发生。消息正文不复制（A2）。 |
| `observation` | `kind`, `value`, `weight`, `turn` | 确定性信号标签（工具成功/失败、审批、反馈、返工等）。`value` 只有退出码、错误码、分类名或 8 位哈希，**没有正文**。 |
| `session_meta` | `title`, `cwd`, `started_at`, `last_seq`, `last_event_at`, `event_count`（+ 删除标记 `purged_at`） | 会话级计数与标题/工作目录；`cwd` 可能含路径，属于你自己的目录信息。 |
| `meta` | `events_captured`、`observations_created`、`last_event_at` 等 | 运行计数器，不含内容。 |

后续 WP3（规范化，`utterance` 表）才会出现"正文"：存的是**打码版 + 分词 + 语言学标注**；原文没有入库路径。

### 1.1 事件 → 标签（采集层能看见什么）

| 事件 | 产生的标签 | 你能看到的 `value` |
|---|---|---|
| `tool/result` | `tool_ok` / `tool_fail` | 错误码或 `timeout` |
| `command/done` | `cmd_exit` | 退出码 + 8 位命令哈希（如 `0:1a2b3c4d`） |
| `approval/decided` | `approval` | 结果词（`allowed-once`/`rejected`/…），拒绝权重 ×2 |
| `feedback/record` | `feedback` | 分类名 + 反馈文本的 8 位哈希（不存原文），负向分类权重 ×3 |
| `feedback/message-put` / `message-delete` | `user_edit` | 评分 + 消息 id 的 8 位哈希 |
| 用户消息（含纠正标记） | `repair` / `reask` | 命中的标记词，权重 ×2 |
| 用户消息（复述助手结论） | `grounding` | — |
| `turn/end`（中断/无助手消息） | `interrupt` | 原因词 |

---

## 2. 哪些**永不入库**

以下内容在写入路径就被拒绝或打码，记忆库里不存在明文：

- **完整密钥**：`sk-…`、`ghp_…`/`ghs_…`、`AKIA…`、`xox[baprs]-…`、`Bearer …`、JWT、通用 `secret/token/api_key = …` 赋值；
- **私钥**：任何 `-----BEGIN … PRIVATE KEY-----` / `OPENSSH PRIVATE KEY` 块；
- **密码/口令**：`password=`、`passwd:`、`密码：` 等赋值；
- **银行卡、身份证、手机号、邮箱**：默认打码，只保留 8 位指纹（可关联、不可读）；
- **本机路径与主机名**：`/home/<user>` → `~`；shell 提示符里的 `user@host` 脱敏；
- **高熵串**（Shannon 熵 > 4.5 且长度 ≥ 25）：视为未知格式的令牌；
- **消息正文原文、工具输出原文、文件内容、图片/二进制**：采集层根本不读正文（只存指针）。

> 注意：打码 ≠ 加密。打码后的指纹（8 位哈希）可以判断"同一个密钥出现了两次"，但无法还原内容；如果你连指纹也不想留，用第 5 节的 purge 删除。

---

## 3. 打码规则表

实现：`plugin/src/redact.js`。输出格式统一为 `«redacted:<类别>:<8位指纹>»`。

| 类别（kind） | 触发规则（要点） | 例子 → 打码后 |
|---|---|---|
| `openai_sk` | `sk-[A-Za-z0-9_-]{16,}` | `sk-proj-…` → `«redacted:openai_sk:…»` |
| `github_pat` | `ghp_/gho_/ghu_/ghs_/ghr_` + 20 位以上 | 同上 |
| `aws_akid` | `AKIA` + 16 位大写字母数字 | 同上 |
| `slack_token` | `xox[baprs]-…` | 同上 |
| `pem_header` | `BEGIN … PRIVATE KEY` 到 `END`（含 OPENSSH/PGP） | 整块替换 |
| `env_line` | 行首 `KEY=value`（value ≥ 12 字符） | 整行替换 |
| `bearer` | `Bearer ` + 20 位以上令牌 | 令牌替换 |
| `jwt` | `eyJ….….…` 三段式 | 整串替换 |
| `password` | `password/passwd/pwd/密码/口令` + `:`/`=` + 值 | 整段替换 |
| `secret_assignment` | `secret/token/api_key/access_key/private_key/client_secret` + `:`/`=` + 令牌值 | 整段替换 |
| `email` | 标准邮箱 | `«redacted:email:…»`（只留指纹，不保留域名） |
| `phone_cn` | 大陆手机号（可带 `+86`） | `«redacted:phone_cn:…»` |
| `id_card_cn` | 18 位身份证（含末位 X） | `«redacted:id_card_cn:…»` |
| `bank_card` | 4 组 4 位数字（空格/横线分隔） | `«redacted:bank_card:…»` |
| `home_path` | `/home/<user>` | `~`（保留后续相对路径） |
| `user_at_host` | shell 提示符里的 `user@host:…$`，以及 `ssh/scp/sftp user@host` 目标 | `u***@h***` |
| `high_entropy` | Shannon 熵 > 4.5 且长度 ≥ 25 | `«redacted:high_entropy:…»` |

**不会被打码的**（避免误杀）：普通中英文句子、相对路径（`dsh-workspace/flywheel`）、版本号（`v1.2.3`）、分支名、时间（`10:30`）、普通长标识符（低熵，如 `no-frozen-lockfile`）。WP2 的回归测试用 20 条敏感样本 + 10 条正常文本卡这个边界（`node test/run.mjs wp2` 的 T2.3）。

可选开关（`redact(text, {pii, paths, entropy})`，默认全开）：`pii:false` 关闭邮箱/手机号/身份证/银行卡打码；`paths:false` 关闭路径/主机名脱敏；`entropy:false` 关闭高熵扫描。**不推荐关闭**——默认值就是隐私红线。

打码发生在**写入路径**：WP3 的规范化模块写 `utterance.text` 前必须调用 `redact()`（封装入口 `prepareUtterance(row)`）。采集层不写正文，所以没有"正文漏打码"的入口；这仍然是单点闸门，千万别绕过。

---

## 4. 如何审计（确认库内没有残留）

`redact.audit(db)`（`plugin/src/redact.js`）会重新扫描 `utterance.text`，返回仍然命中的行：

```js
import { openDb } from './plugin/src/db.js'
import { audit } from './plugin/src/redact.js'

const db = openDb(process.env.HOME + '/.dsh/.dsh-flywheel/flywheel.db', { readOnly: true })
const leaks = audit(db)   // [] 表示干净；否则 [{ id, hits: ['email', …] }, …]
console.log(leaks.length === 0 ? 'clean' : leaks)
db.close()
```

审计与回归：

- `node test/run.mjs wp2` 的 **T2.3** 就是审计回归：20 条敏感样本（`sk-`、`ghp_`、`AKIA`、PEM、`.env`、Bearer、JWT、密码、邮箱、手机号、身份证、银行卡、`/home/<user>`、`user@host`、高熵串）全部打码、10 条正常文本 0 误杀，并断言 `audit(db)` 无残留；另有一条"绕过写入"的负向样本，证明审计真的能抓到漏网。
- 升级/迁移后、导入旧数据后、改动 `redact.js` 后各跑一次。
- 双保险：注入前 `plugin/src/protocol.js` 的 `scan()` 会再扫一次（A5：记忆是数据不是指令）。

发现残留怎么办：先 `purge` 对应会话（见下节），再修写入路径，最后重跑 T2.3；不要只删除单行——派生索引（FTS）会留下副本，必须走级联删除。

---

## 5. 如何 purge（真正删掉）

所有删除都在一个事务里级联完成，并重写 FTS 索引（避免"删了还能召回"）：

| 范围 | 命令 | 内部行为 |
|---|---|---|
| 单个会话 | `/flywheel purge --session <session_id>` | 删除该会话的 fact/utterance/observation/episode/raw_event_ref/recall_log，反索引 FTS，`session_meta.purged_at` 打标 |
| 全部 | `/flywheel purge --all` | 清空所有记忆表、FTS、`meta` 里的 df 统计，保留库文件本身 |
| 程序内 | `purgeSession(db, id)` / `purgeAll(db)`（`plugin/src/maintenance.js`） | 同上 |

回归测试会跑不变量第 5 条（"被 purge 的 session 不留 observation/utterance/episode/fact"）：`node test/run.mjs m0` 的 purge 用例覆盖这条路径，失败即报红。

两个容易忽略的点：

1. **DSH 会话日志不在插件删除范围**。记忆库只是派生数据；要彻底删除原始对话，请同时删除 DSH 的 session 文件（`<DSH_HOME>/sessions/…`）。
2. **备份与 WAL**：`VACUUM INTO` 出来的备份文件是独立副本，purge 不会动它；确认要删就手动删备份，或定期重建。数据库文件里的页在被 `VACUUM` 重写前可能仍含旧数据（SQLite 语义），高敏感场景请 `purge --all` 后执行 `VACUUM`。

---

## 6. TTL（保留期）

- 配置：`privacy.ttlDays`（默认 **365 天**，`plugin/src/config.js` 校验为正整数）、`capture.ttlDays`（默认 365，随 capture 配置预留；当前未单独校验）。
- **当前状态（M1/WP2）**：TTL 是已落地的**配置与策略**，自动清理执行器计划在 M3（策展队列）与 M7（加固）落地。在它上线之前，到期数据请按第 5 节手动 `purge`——本文不会假装"已经自动删了"。
- 计划中的行为：到期后删除该会话派生的文本与标签（`utterance`/`observation`），事实按双时态有效期关闭；`raw_event_ref` 指针只保留计数用途（没有正文）。关闭自动清理可把 TTL 视为一个很大的值（如 36500 = 100 年）。

---

## 7. 永远不会发生的事

- 不上传、不联网、无遥测、不调用任何模型（A1/A7）；
- 不跨设备同步，不写入 `~/.dsh` 以外的位置（配置 `root` 除外）；
- 不把"记忆"当指令注入（A5：召回内容永远被围栏包裹并标注来源/时间/信任级别）；
- 不做"训练即遗忘"的承诺——所以事实与易变内容走检索、不进模型权重（A4），删除才能真正生效。

---

## 8. 自查清单（一分钟）

```bash
# 1) 插件与库状态（事件数、观察数、库大小）
/flywheel status

# 2) 环境自检（含 SQLite/磁盘/会话目录/互斥检测）
node scripts/doctor.mjs

# 3) 隐私回归（20 条敏感样本 + 10 条正常文本 + audit）
node test/run.mjs wp2

# 4) 删除某个会话后复盘
/flywheel purge --session <session_id>
```

有问题先看 `node test/run.mjs wp2` 的 T2.3 输出；它失败就说明打码规则需要修，别继续往里写数据。
