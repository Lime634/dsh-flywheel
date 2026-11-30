# Flywheel 本地记忆数据集 Datasheet

> 数据集形态：`flywheel-dataset/3`，样本为 JSONL（每行一条）。
> 生成器：`train/export.mjs`（WP8 T8.1–T8.2 + T9.7 origin 标注，里程碑 M6）。
> 参考体例：Gebru et al., *Datasheets for Datasets*（2021）。
> 本文是数据集的长期说明；每次导出的具体条数、过滤计数、哈希与复现命令写在导出目录 `datasheet.md` 的**附录 A**，并与同目录 `manifest.json` 一一对应。

---

## 0. 一句话

这是一份**从用户本机 Flywheel 记忆库派生出来的、可审计、可复现的文本数据集**：每条样本都带可解析的来源指针（`source_ref`）与 `origin` 标记（`authored`/`observed`，§2.4），导出前经过精确/近似去重、评测集污染检查、PII 与秘密打码、低质过滤；导出**不做任何模型调用、不联网**，也不包含训练环节。

---

## 1. 动机

Flywheel 的定位是"本地记忆飞轮"，不是训练项目。数据集导出存在的理由只有一个：**让用户与审阅者能够用可复现的方式检查这台机器上到底累积了什么数据**，并在未来某天用户明确批准训练时，有一份已审计的原料。

因此本数据集服务于：

1. **可审计**：每条样本能溯源到某个会话的某条事件（`s:<session_id>:<seq>`）或某个文件（`f:<path>`），无法溯源的样本一律不导出（公理 A3）。
2. **可复现**：同一输入库 + 同一 `--seed`/`--now`，导出的 JSONL 字节一致，`manifest.json` 记录每个文件的 sha256。
3. **可删除**：数据来自库；库里删掉（purge）后重新导出，样本随之消失，不存在旁路副本。
4. **不训练**：用户已明确决定训练不在本项目范围内（ARCHITECTURE §12 仅为存档规格）。本数据集不是训练承诺，不承诺任何训练收益。

---

## 2. 组成

### 2.1 样本类型（`kind`）

| `kind` | 内容 | 文本字段 | 来源 |
|---|---|---|---|
| `fact` | 双时态事实三元组 | `text = "<subject> <predicate> <object>"`，另带 `subject`/`predicate`/`object` | `fact` 表，仅 `status='active'` 且未过期 |
| `utterance` | 用户或工具侧的话语 | `utterance.text`（写入时已打码） | `utterance` 表，仅 `role ∈ {user, tool}` |
| `episode` | 会话小结 | `episode.summary` | `episode` 表（本地确定性策展产物） |

**默认不导出**：`assistant` / `system` 角色（模型自产、没有人类/工具验证，§12.1；需显式 `--include-assistant`），`quality=C`（索引标题，需显式 `--include-reference`；`D` 永不导出），`status` 非 `active` 或 `valid_to` 已过期的事实，以及所有无法解析 `source_ref` 的行。

### 2.2 单行字段

```json
{"id":"…","kind":"fact|utterance|episode","text":"…","subject":"…","predicate":"…","object":"…",
 "source_ref":"s:<session_id>:<seq> 或 f:<path>","source_kind":"user_assert|tool_output|doc|note|assistant_claim|inferred|episode",
 "trust":"T0|T1|T2|T3","origin":"authored|observed","quality":"A|B|C","role":"user|assistant|tool",
 "valid_from":1700000000000,"confidence":0.9,"split":"train|val"}
```

- `subject`/`predicate`/`object` 仅 `fact` 行存在；其余行只有 `id`/`kind`/`text`/溯源/打分字段。
- `source_ref` 规范化形式见 `plugin/src/refs.js`：`s:<session_id>:<seq>` 解析到 `raw_event_ref`，`f:<path>#L<n>` 解析到磁盘文件与行号。
- `trust` 取自 ARCHITECTURE §14.4：`T0` 用户直述、`T1` 工具输出、`T2` 文档/派生、`T3` 模型推断。
- `origin` 见 §2.4：`authored`（人写/审校）或 `observed`（会话采集）；键序固定在 `trust` 之后。
- `quality` / `role` 见 §2.5；键序固定在 `origin` 之后、`valid_from` 之前。
- `confidence`：事实用库内 `confidence`；话语按 `trust` 映射（T0=0.9 / T1=0.8 / T2=0.6 / T3=0.4）；小结用 `salience`。**它是检索排序用的代理分，不是实测采纳率**（§11.2 的校准曲线未参与本导出）。
- `split`：`sha256("${seed}:${id}")` 前 32 位 → `[0, 0.15)` 为 `val`，其余 `train`。同一 `(seed, id)` 永远落在同一侧，不做重新洗牌。

### 2.3 来源分布

- 事实：`source_kind` 由抽取路径决定（用户断言 / 工具输出 / 文档 / 推断），`trust` 随来源分级。
- 话语：只保留 `role=user`（→ `user_assert`）与 `role=tool`（→ `tool_output`）。
- 小结：`source_kind='episode'`，`trust=T2`，由本地确定性策展生成（零模型调用）。
- 每条样本的来源条数、`source_kind` 分布、`trust` 分布、`origin` 分布、`kind` 在 train/val 两侧的拆分，均在导出目录 `datasheet.md` 附录 A.3 与 `manifest.json` 的 `rows` 中逐项列出。

### 2.4 三态：Brief / Dataset / Reference（T10）

数据层用 `quality`（内容形态）+ `origin`（来源）+ `usage`（用途）三者共同决定一条记忆去哪：

| `quality` | 含义 | 典型来源 | Brief | Dataset（默认） | Reference |
|---|---|---|---|---|---|
| `A` | 完整、可执行的人写笔记 | `notes.md` 实体验、`/flywheel note` | ✅ | ✅ | ✅ |
| `B` | 完整句子 / 段落 | docs sources 的正文段落、长会话话语 | ✅ | ✅ | ✅ |
| `C` | 索引标题 / 目录行 | dsh-stack 迁移的 503 条、Markdown 标题 | ❌ | ❌（`--include-reference` 才收） | ✅ 可检索 |
| `D` | 垃圾 / 占位 | 空串、TODO、纯标点 | ❌ | ❌ 永不 | ❌ |

| `origin` | 含义 | Brief | Dataset |
|---|---|---|---|
| `authored` | 人写或人审校过 | ✅ **只取这一类** | ✅ 收（按配额） |
| `observed` | 会话自动采集 / 本地策展 | ❌ | ✅ 收 |

- **三个投影不混**：Brief = `origin=authored AND quality IN ('A','B')`；Dataset = `quality IN ('A','B')`（默认）+ role 门 + 配额；Reference = 全部 active 行，**包括 C/D**，可召回但不进两个输出。
- 503 条 dsh-stack 迁移行由 schema v5 迁移强制 `C/reference`，**不删除**，仍进 FTS 可检索（`subject=stack:<path>:<line>`）。
- `manifest.rows.by_origin` / `by_quality` / `by_role` / `avg_len` / `heading_ratio` 给出可审计统计；附录 A.3 同时写入三张表。
- 配额：`authored_ratio`（默认 0.6）只在存在 observed 对照时生效；`domain_ratio`（默认 0.4）只约束带 `domain` 的行。二者只裁剪、不补足；authored-only 语料永不被砍到 0。
- CLI：`--origin authored|observed|both`、`--include-reference`、`--include-assistant`、`--authored-ratio <0-1>`、`--domain-ratio <0-1>`。选择全部写入 `manifest.options`。

### 2.5 quality / role 的判定

- `quality` 由 `plugin/src/quality.js` 的**确定性规则**给出（无模型/网络）：空/纯标点/占位/`<8` 字 → D；标题形态（`#`、编号、`第X章`、`一、`、短冒号标签）→ C；`>=40` 字且句末标点 → A（`source_kind=note`）或 B（其余）；`16–39` 字完整句 → B；其余 → C。
- `role` 由 `plugin/src/role.js` 从 `source_kind` 推断：`user_assert/doc/note/inferred → user`，`tool_output/episode → tool`，`assistant_claim → assistant`；`system` 归为 assistant。Dataset 默认只收 `user`/`tool`，`assistant` 需 `--include-assistant`。
- 导入真实笔记：`node scripts/import-notes.mjs --notes <notes.md> --to <db>`；只识别 `- [YYYY-MM-DD] <text>`，非法日期跳过，写入 `quality=A / usage=brief+dataset / role=user / origin=authored`，按内容幂等。
- 质量迁移/审计：`node scripts/migrate-quality.mjs --db <db> [--dry-run] [--json]`；重跑幂等，显式 A/B 不会被降级，503 行始终强制 C/reference。

---

## 3. 构建流程

全部由 `node train/export.mjs` 完成，输入库以**只读**方式打开（`openDb(path, {readOnly: true})`），不存在"边导出边改写库"的路径。

### 3.1 导出前排除（不进流水线，单独计数）

| 计数键 | 含义 |
|---|---|
| `skipped.no_source` | 没有 `source_ref`，或该指针无法解析（会话/seq 不存在、文件不存在）→ 违反 A3，直接不导出 |
| `skipped.self_generated` | `role=assistant`（模型自产、未验证，§12.1；事实与话语都适用） |
| `skipped.inactive` | 事实 `status≠active`，或 `valid_to` 已过期 |
| `counts.origin_filtered` | 仅当显式 `--origin authored|observed` 时被筛掉的行；默认 `both` 为 0（不是丢弃规则，authored 行在 `both` 下不会被过滤） |

### 3.2 过滤流水线（顺序固定，逐级计数写进 `manifest.filters`）

| 级 | 阶段 | 规则 | 判定 |
|---|---|---|---|
| 1 | `exact-dedupe` | `sha256(normalizeText(text))` 相同即精确重复 | 保留 `source_ref` 最旧的一条（先 `valid_from`，再 `source_ref`，再 `id`） |
| 2 | `near-dedupe` | 字符 5-gram 集合的 Jaccard ≥ 0.8（`dedupe.grams5`；与 `dedupe.jaccard5` 同一判定式） | SimHash-64 汉明距离 > 24 的对不做 Jaccard 比较（预筛）；命中即丢 |
| 3 | `eval-13gram` | 导出样本（`text`/`subject`/`predicate`/`object`）与 `eval/items/*.jsonl` 的 **query + expected** 文本共享任一字符 13-gram | 命中即丢弃并登记样本 id（GPT-3 污染检查惯例） |
| 4 | `pii-rescan` | `plugin/src/redact.js` 扫描 `text`/`subject`/`predicate`/`object` | 命中 → 打码 → 独立重扫；重扫仍命中 → 丢弃 |
| 5 | `low-quality` | 空文本 / 占位串 / 纯标点 / 超长（>4000）/ 未闭合围栏 / `quarantine=1` / **过短（<40 字，最后判定）** | 每条只记一个原因；逐原因计数 |
| 6 | `quality-tier` | 默认只留 `A/B`；`C` 需 `--include-reference`；`D` 永不 | 按 `quality:<tier>` 计数 |
| 7 | `role` | 只留 `user`/`tool`；`assistant` 需 `--include-assistant`；`unknown` 丢弃 | 按 role 计数 |
| 8 | `quota` | authored / domain 占比上限（见 §2.4） | 只裁剪；逐组计数 `authored`、`domain:<name>` |

守恒关系（`manifest` 中可直接验算）：

```
候选 candidates = 导出 exported + 八级丢弃 + skipped.no_source + skipped.self_generated + skipped.inactive
```

`manifest.dropped_by_reason` 把导出前排除与八级原因合并成一张 `{reason: count}`；`manifest.options` 记录本批次开关与阈值。

### 3.3 确定性

- 无 `Math.random`、无 `Date.now()` 参与输出（未给 `--now` 时 CLI 取当前时间，并在 `manifest.now` 中记录；给了 `--now` 则完全可复现）。
- 候选读取一律 `ORDER BY id`；去重按 `(valid_from, source_ref, id)` 固定顺序；输出按 `id` 升序。
- 文件写入后不再改动；`manifest.files[].sha256` 覆盖 `train.jsonl`/`dev.jsonl`/`datasheet.md`。
- **两次运行字节一致**的判据：同一输入库、同 `--seed`、同 `--now`、同输出目录。

---

## 4. 使用建议

- **SFT（风格 / 记忆问答）**：`fact` 适合构造"给定记忆 → 回答"的样本；`utterance` 是用户侧语言风格的来源；`episode` 适合做上下文摘要类样本。若未来构造偏好对，请用 `source_ref` 回到原会话核对，不要只依赖 `text`。
- **评测**：本数据集与 `eval/items/*.jsonl` 已做 13-gram 隔离，可以用于**离线评测**；但禁止把 `eval/items` 的题目再混入数据集后再报告同集评测成绩。
- **train/val 划分**：按 `id` 哈希固定划分，**不要**在同一批实验里重新随机划分后与旧结果比较。
- **DVC 化**：把 `manifest.json` 作为版本锚点；数据变化必须体现为新的 `input.fingerprint` 与新的文件哈希。
- **小数据警示**：这是单人本机数据，量级通常只有数百到数万条。ARCHITECTURE §12 的训练规格与门禁只是存档，不因本数据集存在而生效。

---

## 5. 禁止用途

1. **禁止用于训练安全绕过**（不得用于训练绕过安全策略、越狱、提示注入或社会工程能力）；本数据集不做任何安全对齐价值背书。
2. **不得用于再识别、画像推断、骚扰或对第三方去匿名化**：数据是某个具体用户的私人记忆，`source_ref` 直接指向其会话。
3. **不得上传、转售、合并进公共语料**；默认本地优先（公理 A7）。若要跨设备迁移，先做人工审阅。
4. **不得把 `confidence` 当作真实正确率**使用（代理奖励，需校准）。
5. **不得在未重新批准训练的情况下用于任何训练流程**：本项目当前只交付导出。
6. **不得删除 `source_ref` 后分发**：那会破坏可审计性与删除闭环。

---

## 6. 偏差与风险

| 风险 | 说明 | 现状缓解 |
|---|---|---|
| 单人/单机偏置 | 话题集中在用户自己的工作与工具链；中文占比随用户而定 | 在 `manifest.rows.by_kind`/`by_source_kind` 明示，不宣称代表性 |
| 抽取错误 | 规则抽取会漏抽、错抽（谓词受控词表有限） | 双时态 + `contested` + `quarantine`；导出只取 active 且过滤低质 |
| 去重过删/漏删 | 近似重复阈值 0.9 可能把改写过的同义句当重复丢弃；SimHash 预筛会漏掉少数高 Jaccard 对 | 阈值与预筛参数写进 `manifest.pipeline`；逐级丢弃数可复核 |
| 污染检查不充分 | 13-gram 只能发现**逐字**重叠，改写后的题目无法发现 | 与 `eval/items` 的 query/expected 做 13-gram 隔离，overlap 强制 0；抽样方法见附录 A.5 |
| 时间漂移 | 事实是双时态的，导出只截取 `--now` 时刻有效的版本 | `valid_from` 随行导出；旧版本留在库中可重导 |
| 置信度膨胀 | `confidence` 是存储侧代理分 | 文档明示，未校准前不得用于训练加权 |
| 隐私残留 | 打码是规则式的，未知格式的敏感串可能漏网 | 双重扫描 + 导出后终检（残留即中止导出）+ `purge` 后重导 |
| 数据量不足 | 个人数据不足以支撑有意义的微调 | 训练已暂缓；只承诺导出与审计 |

---

## 7. 隐私处理

### 7.1 打码类别（`plugin/src/redact.js`，输出 `«redacted:<kind>:<8位指纹>»`）

| 类别 | 触发要点 |
|---|---|
| `openai_sk` / `github_pat` / `aws_akid` / `slack_token` | 各家 token 形态 |
| `pem_header` | `-----BEGIN … PRIVATE KEY-----` 起至块尾 |
| `env_line` | 行首 `KEY=value`（value ≥ 12 字符） |
| `bearer` / `jwt` | `Bearer <token>`、三段式 JWT |
| `password` | `password`/`passwd`/`pwd`/`密码`/`口令` + `:`/`=` + 值 |
| `secret_assignment` | `secret`/`token`/`api_key`/`access_key`/`private_key`/`client_secret` 赋值 |
| `email` / `phone_cn` / `id_card_cn` / `bank_card` | 邮箱、中国大陆手机号、身份证、银行卡 |
| `home_path` | `/home/<user>` → `~` |
| `user_at_host` | shell 提示符 / `ssh`、`scp` 目标里的 `user@host` |
| `high_entropy` | 长度 ≥ 25 且 Shannon 熵 > 4.5 的串（未知格式令牌） |

打码**不是加密**：8 位指纹只能用于关联"同一个值出现两次"，不可还原。

### 7.2 导出时的隐私闸门

1. 每个字符串字段（`text`/`subject`/`predicate`/`object`）先打码；命中按字段记入 `manifest.pii.mask_kinds`（同一行多个字段命中会计多次）。
2. 打码结果再做一次**独立重扫**；仍有命中 → 整行丢弃（`manifest.pii.rescan_dropped`）。
3. 全部导出行的最终扫描必须 `manifest.pii.leaks == 0`，否则导出抛错中止（fail closed），不产出半成品。

### 7.3 审计方法

```bash
node train/export.mjs --db <flywheel.db> --out <dir> --now <ms> --seed 7
# 1) 看 manifest.pii / manifest.contamination / manifest.filters
# 2) 对导出文本独立复扫（任何命中即视为导出被篡改或绕过）
node --input-type=module -e "
import {readFileSync} from 'node:fs'
import {redact} from './plugin/src/redact.js'
let leaks = 0
for (const file of ['train.jsonl','dev.jsonl']) {
  for (const line of readFileSync(file,'utf8').split('\n').filter(Boolean)) {
    const row = JSON.parse(line)
    for (const field of ['text','subject','predicate','object']) {
      if (typeof row[field] === 'string') leaks += redact(row[field]).hits.length
    }
  }
}
console.log('residual PII hits:', leaks)
"
```

- 数据库内的 `redact.audit(db)` 另行检查写入路径是否漏扫。
- 删除闭环：`purge` 删会话 → 重新导出；旧导出目录应随之废弃（`manifest.input.fingerprint` 会变化）。

---

## 8. 维护者与版本

| 项 | 值 |
|---|---|
| 维护者 | Lime634（个人项目） |
| 数据集格式 | `flywheel-dataset/3`（v2 → v3：行内新增 `quality`/`role`；`manifest.rows` 新增 `by_quality`/`by_role`/`avg_len`/`heading_ratio`；流水线扩为 8 级） |
| 生成器版本 | `t10.1-1`（`train/export.mjs` 顶部常量） |
| 库 schema | 由 `plugin/src/migrations.js` 的 `SCHEMA_VERSION` 决定（v5 起含 `fact.quality/usage/role`），导出写入 `manifest.input.user_version` |
| 变更流程 | 改行结构 / 过滤语义 / 阈值 / origin 语义 → 升 `FORMAT` 或 `GENERATOR_VERSION`，并在本文件记录原因 |
| 版本锚点 | 每批次以 `manifest.json` 的 `input.fingerprint` + `files[].sha256` 为准 |

---

## 9. 许可

- 生成器代码与本文档：仓库根 `LICENSE`（MIT）。
- **数据本身不随仓库分发**：它是用户本机的私人记忆派生数据，版权与处置权归用户本人。导出目录只应保存在用户自己控制的介质上。

---

## 10. 复现命令

```bash
# 标准导出（可复现：同库 + 同 seed + 同 now → 字节一致）
node train/export.mjs --db <flywheel.db> --out <dir> --now 1700000000000 --seed 7

# 只统计、不写任何文件
node train/export.mjs --db <flywheel.db> --out <dir> --now 1700000000000 --dry-run

# 按 origin 收窄（默认 both；authored 行在 both 下绝不被过滤）
node train/export.mjs --db <flywheel.db> --out <dir> --now 1700000000000 --origin authored
node train/export.mjs --db <flywheel.db> --out <dir> --now 1700000000000 --origin observed

# T10 开关（都记录进 manifest.options）
node train/export.mjs --db <flywheel.db> --out <dir> --include-reference   # 收 C（Reference 索引）
node train/export.mjs --db <flywheel.db> --out <dir> --include-assistant   # 收 assistant
node train/export.mjs --db <flywheel.db> --out <dir> --authored-ratio 0.5 --domain-ratio 0.3

# 回归测试（T8 + T9.7 + T10）
node test/run.mjs t8.1 t8.2 t9.7 t10.1 t10.2 t10.3 t10.4 t10.5 t10.6 t10.10 m6 --no-color
```

导出目录内容：`train.jsonl`、`dev.jsonl`、`datasheet.md`（本文 + 附录 A 批次记录）、`manifest.json`。

> 附录 A 由 `train/export.mjs` 在每次导出时自动生成，包含本批次的复现命令、文件 sha256、组成分布、逐级过滤计数、污染与隐私结果。**正文与附录冲突时，以 `manifest.json` 为准并视为异常。**
>
> “字节一致”的完整判据：同一输入库 + 同一 `--out` + 同一 `--seed`/`--now`。换 `--out` 目录时 `datasheet.md` 里的复现命令随之变化（因此其哈希与 `manifest.files` 中的 datasheet 项不同），但 `train.jsonl`/`dev.jsonl` 与逐级计数保持不变。
