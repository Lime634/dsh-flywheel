# WBS-T10 — 数据质量：Brief / Dataset / Reference 三态

> 前置阅读：`ARCHITECTURE.md` §1.5（两种输出）、§6（策展）、§9.2（检索）、§12（导出）、§13（评测）；`docs/USER-MANUAL.md`；本文件替代"直接训练索引标题"的现状。
> 背景证据（2026-12-01 审计线上库）：迁移自 dsh-stack 的 503 条 `authored` 事实全部来自 `import-stack.md` 的 Markdown 索引——中位长度 **12 字**，**79%** 是标题（`1.1 观察清单`、`4. 动作`），**98%** 无句末标点，过基础质量门（≥40 字、非标题）的只有 **4/503**；真正的笔记只有 **2 条**（stack `kind=note`）。`notes.md` 里有 4 条完整经验未被导入。

---

## 0. 结论与目标

**问题**：当前「训练集」里 99% 是目录标题，不是可训练语料；「交接包」的名片/手册也被这些标题占满。继续在这上面做 Brief/Dataset 等于把索引当知识。

**目标**：同一个库，三种用途，各自有硬门：

| 用途 | 内容 | 进入条件 | 不满足时 |
|---|---|---|---|
| **Brief**（交接包） | 名片、操作手册、禁项、项目状态 | 质量档 A/B + 有来源 + 未过期 | 不出现 |
| **Dataset**（训练集） | 句子级语料、偏好对、弃答集 | 质量门 + 去重 + 角色标记 + 无污染 | 不进导出 |
| **Reference**（检索参考） | 索引标题、文档条目、原始片段 | 可检索即可 | 保留在库，不进 Brief/Dataset |

**质量原则**：宁可 50 条真笔记，不要 500 条标题（LIMA）；自动过滤低质（AlpaGasus / DEITA）；近重复必须去（Lee et al.）；不拿模型自己的输出喂自己（Curse of Recursion）；Brief 有预算与顺序（LLMLingua / Lost in the Middle）。

**非目标**：不引入在线模型打分（A1 保持）；不做图谱/向量；不改检索主体；不删历史数据（只改用途标记）。

---

## 1. 质量维度与可操作定义

借 QuRating 的四维（写作风格、专业度、事实性、教育价值）落成**确定性规则**（零模型、可测试）：

| 维度 | 规则（示例） | 权重 |
|---|---|---|
| 完整句 | 长度 ≥40 字；含 `。！？；` 或英文句末标点；非标题 | 0.35 |
| 非标题 | 不匹配 `^#`、`^\d+(\.\d+)*[.、]`、`^第[一二三四五六七八九十]+[章节]`、`^[一二三四五六七八九十]+[、.]`；不以 `：` 结尾的短行 | 0.25 |
| 信息密度 | 含技术名词/动词/数字/因果词（因为/所以/避免/必须/不要）≥2 个 | 0.20 |
| 可溯源性 | `source_ref` 可解析、日期存在、origin 正确 | 0.10 |
| 事实性/教育价值 | 含步骤、判据、对比、数字约束；无 `TODO/待定/…` | 0.10 |

**分档**：

- **A（note）**：`/flywheel note` 审校后写入、`notes.md` 解析出的完整经验；
- **B（paragraph）**：文档正文段落（≥40 字、句子完整），由 sources 提取；
- **C（index）**：标题、目录项、短标签（当前 503 条）；
- **D（junk）**：空、纯标点、重复模板。

**分类器验收**：人工标 100 条（A/B/C/D 各 25），规则 F1 ≥0.95；不达标才考虑离线训练轻量分类器（TF-IDF + 逻辑回归），**仍不许在线调用**。

---

## 2. 文献依据 → 硬约束

| 文献 | 结论/方法 | 对本项目的约束 | 任务 |
|---|---|---|---|
| [LIMA (2305.11206)](https://arxiv.org/abs/2305.11206) | 1k 条精选数据即可对齐；质量与多样性优先 | Dataset 宁少勿滥；设最小可用条数而非追求行数 | T10.6 |
| [AlpaGasus (2307.08701)](https://arxiv.org/abs/2307.08701) | 52k→9k 过滤后更好 | 自动过滤低质行（标题、短标签、模板） | T10.3/T10.6 |
| [DEITA (2312.15685)](https://arxiv.org/abs/2312.15685) | 复杂度+质量+多样性，6k 即达 SOTA | 选择三维度；Brief 用 MMR 保多样性 | T10.5/T10.6 |
| [QuRating (2402.09739)](https://arxiv.org/abs/2402.09739) | 写作风格/专业度/事实/教育四维可评 | 质量维度定义与人工标注口径 | T10.3 |
| [Dedup (2107.06499)](https://arxiv.org/abs/2107.06499) | 近重复导致逐字复制与记忆化 | 精确 + MinHash 近重去重；保留最新/最高质量 | T10.6 |
| [Curse of Recursion (2305.17493)](https://arxiv.org/abs/2305.17493) | 训练自身生成会模型崩溃 | 行级 `role` 标记；默认排除模型生成文本作训练目标 | T10.6 |
| [Lost in the Middle (2307.03172)](https://arxiv.org/abs/2307.03172) | 长上下文首尾更受关注 | Brief 把禁项/关键约束放首尾；控制长度 | T10.5 |
| [LLMLingua (2310.05736)](https://arxiv.org/abs/2310.05736) | 提示压缩可行 | Brief 裁剪顺序：项目状态→手册→禁项（保禁项） | T10.5 |
| [DoReMi (2305.10429)](https://arxiv.org/abs/2305.10429) | 领域配比显著影响效果 | Dataset 按 authored/observed、来源域名做配额 | T10.6 |
| [Data Selection Survey (2402.16827)](https://arxiv.org/abs/2402.16827) | 选择方法分类学 | 采用"规则过滤 + 打分选择 + 配额"三层，不上重型模型 | 全 |
| [RAG (2005.11401)](https://arxiv.org/abs/2005.11401) / [MemGPT (2310.08560)](https://arxiv.org/abs/2310.08560) | 事实放检索，不放权重 | Reference 保留检索；事实不进训练集 | T10.4 |

---

## 3. 算法

### 3.1 质量分类（T10.3）

```text
tier(text, meta):
  if 空/纯标点/长度<8           -> D
  if 标题正则 or 长度<16 且无动词 -> C
  if 长度>=40 and 句末标点      -> A/B（按 source_kind: note→A, 其他→B）
  else                          -> B（低分）或 C
score = 0.35*sentence + 0.25*not_heading + 0.20*density + 0.10*provenance + 0.10*factual
```

规则参数可测：标题命中率、A/B 准确率、误杀率（把真笔记判成 C）。

### 3.2 去重（T10.6）

- 精确：`sha256(normalize(text))`；
- 近重：5-shingle MinHash，Jaccard ≥0.8 视为重复；
- 冲突保留：tier 高 > 新 > confidence 高；
- 标题先归一化（去序号、空白、标点）再判重。

### 3.3 Brief 选择（T10.5）

1. 候选：`quality IN (A,B)` 且 active、未过期、quarantine=0；
2. 分节配额：名片 ≤5、手册 3–5、禁项 ≤5、项目状态 ≤5；
3. 节内 MMR（λ=0.7）保多样；
4. 预算：token 背包，优先级 `tier*0.5 + recency*0.3 + confidence*0.2`；
5. 裁剪顺序：项目状态 → 手册 → 禁项（禁项最后裁）；
6. 顺序：禁项置首、名片次之（Lost in Middle 首尾效应）；
7. 每行保留 `source_ref` 与日期；总 token ≤2000。

### 3.4 Dataset 选择（T10.6）

```
gate: tier in (A,B) AND role labeled AND len in [40, 4000]
      AND PII clean AND 13-gram not in eval holdout
      AND not near-dup
quota: authored ≤ 60%? （可配）；每个 source/domain ≤ 40%
split: 按 hash 分层 train/val（保持来源分布）
report: rows, by_quality, by_origin, by_role, dropped_by_reason, avg_len
```

- 行结构增加：`quality`, `role`（user/assistant/tool），`origin` 已有；
- 默认**不导出 C/D**；`--include-reference` 显式才带；
- Dataset 与 Brief 的 C 类处理一致：保留 Reference 检索，不进两输出。

### 3.5 角色与自噬（T10.6）

- `utterance` 已有 role 时直接标；缺失时按事件来源推断（user/tool/assistant）；
- 默认策略：`role=assistant` 不入训练目标（防自噬），但保留统计；
- 用户显式开启 `dataset.includeAssistant=true` 才导出（写入 datasheet 警示）。

---

## 4. 存量数据迁移（T10.4）

1. 503 条导入行：`usage='reference'`, `quality='C'`，保留检索；不删；
2. 解析 `notes.md` 4 条 `- [日期] 文本`：插入 `source_kind='note'`, `origin='authored'`, `quality='A'`, `usage='brief+dataset'`，`source_ref=f:<notes.md>#L<n>`；幂等（按 hash）；
3. docs sources 同步改为**提段落不提取标题**（按 `##` 切块，取块内正文段落），`quality='B'`；
4. 迁移脚本可重跑，带 `--dry-run` 与报告。

---

## 5. 任务清单（估时 21 h）

| ID | 任务 | 依赖 | 产出 | DoD | 估时 |
|---|---|---|---|---|---|
| T10.1 | schema 增列与迁移：`quality`, `usage`, `role` | — | `migrations.js`、`schema.sql` v5 | 旧库升级不丢行；幂等；测试 | 2 h |
| T10.2 | `notes.md` 解析导入 | T10.1 | `scripts/import-notes.mjs` | 4 条 A 入库；可重跑；日期/来源正确 | 1.5 h |
| T10.3 | 质量规则分类器 + 100 条金标 | T10.1 | `plugin/src/quality.js`、`test/t10-quality.mjs` | F1 ≥0.95；标题误杀率 ≤2% | 2.5 h |
| T10.4 | 存量 503 条降级 + sources 段落提取 | T10.3 | 迁移脚本、sources 改造 | 503 → reference/C；新文档段 → B | 2 h |
| T10.5 | Brief 选择重写 | T10.3 | `brief.js` | 标题 0 条；≤2000 tok；禁项优先；哈希稳定 | 3 h |
| T10.6 | Dataset 导出门 + 去重 + 配额 + role | T10.3 | `train/export.mjs`、datasheet | 无 C/D；近重去重；by_quality/by_role 统计 | 3.5 h |
| T10.7 | 面板质量摘要与过滤 | T10.5/6 | `client.js`、panel 契约 | 显示 avg_len/标题占比/低质数；可按 quality 过滤 | 2 h |
| T10.8 | 测试与端到端验收 | 全部 | `test/t10-*.mjs` | `--all` 全绿（347+new） | 2.5 h |
| T10.9 | 文档与手册同步 | 全部 | README、USER-MANUAL、panel-data | 门禁与字段说明一致 | 1 h |
| T10.10 | 验收运行（含人工 14 项增量） | 全部 | PROGRESS 证据 | 门禁 G10 全过 | 1 h |

关键路径：T10.1 → T10.3 → T10.5/T10.6 → T10.8 → T10.10（约 15 h）。

---

## 6. 质量门（G10）

- **G10.1** Brief：标题型条目 **0**；≤2000 tok；每行有 `source_ref`+日期；禁项在最前。
- **G10.2** Dataset：`quality in (A,B)` 100%；无近重（抽样 Jaccard<0.8）；`role` 全覆盖；datasheet 含 `by_quality`/`by_role`/`dropped_by_reason`；最低可用行数 ≥50（当前 4）。
- **G10.3** 分类器：100 条金标 F1 ≥0.95；A 类误杀 ≤2%。
- **G10.4** 面板：Dataset 视图显示质量摘要；可按 quality 过滤。
- **G10.5** 回归：`node test/run.mjs --all` 全绿；常驻注入仍默认 0 token。

---

## 7. 风险

- **数据太少**：真笔记只有 4 条，Dataset 会很小——这正是 LIMA 的取舍；先补真实使用中的 note，不靠放大索引。
- **规则误杀**：中文短句/命令式笔记容易被判 C；用金标调阈值，保留人工 override 字段。
- **角色缺失**：历史 utterance 可能没有 role，按来源推断并标 `role=unknown`，不默认进训练。
- **Brief 质量依赖 profile**：名片槽位仍空时先展示"暂无"，不用标题填充。

---

## 8. 新会话启动提示词

```
读 dsh-workspace/flywheel/WBS-T10.md 与 ARCHITECTURE.md §1.5、§6、§9.2、§12、§13、§14.6，按 T10.1–T10.10 实施数据质量三态（Brief/Dataset/Reference）。

硬约束：
- 不改检索主体、不加在线模型调用（A1）；质量分类只用确定性规则；
- 503 条迁移索引降级为 reference（可检索、不进两输出），不删；
- notes.md 的 4 条真笔记导入为 quality=A；docs sources 改为提段落不提标题；
- Dataset 默认只导出 A/B，近重去重、role 标记、配额与 datasheet 统计；
- Brief 只取 A/B，禁项优先，≤2000 tok，标题 0 条。

每完成一任务更新 .dsh-handoff/memory-flywheel/PROGRESS.md，done 附命令输出；先跑 `node test/run.mjs --all` 确认基线 347/347。
```
