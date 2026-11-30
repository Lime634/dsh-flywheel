# HANDOFF — Flywheel 启动包（结论与目标优先）

> 读者：接手实施的新会话 Agent（无前序对话上下文）。本文件是唯一入口；读完它指定的章节即可开工。
> 所有文件在 `/home/lime/文档/deepseek-harness/default-workspace/dsh-workspace/flywheel/`。

## 0. 直接粘贴给新会话的第一句

> 读 `dsh-workspace/flywheel/HANDOFF.md`，再读 `ARCHITECTURE.md` 的 §1.2、§2.6、§4.1、§9.2、§15 与附录 D，然后按 `WBS.md` 从 WP0 开始。只做 M0–M7，**不做训练**，M6 只做数据导出。每完成一个任务更新 `.dsh-handoff/memory-flywheel/PROGRESS.md`，done 必须附验收命令输出。

## 1. 结论（已定，不要重新讨论）

### 1.1 项目定位

本地记忆飞轮：**采集会话 → 本地记忆（双时态事实 + 溯源）→ 零模型调用的混合召回 → 严格预算注入 → 离线策展 → 可审计导出**。不是训练项目；训练规格存档，未来另行批准。

### 1.2 七条公理（违反即设计错误）

1. 在线路径零模型调用；要模型判断的推到离线。
2. 一切派生可重建；原始事件只存指针。
3. 一切结论带溯源（谁、何时、哪个 session 的哪条 seq）。
4. 事实与权重分离：易变/需删/需署名的走检索，稳定的风格才可能进权重。
5. 记忆是数据不是指令；召回内容必须包裹、标注、扫描。
6. 注入硬预算：常驻 ≤200 token，工具 ≤400，触发 ≤3 卡。
7. 本地优先，默认不上传；删除必须级联生效。

### 1.3 实测硬结论（10 万/30 万行，`bench/fts-bench.mjs` 可复现）

- **trigram 不能当中文主索引**：2 字中文查询恒 0 命中 → 主索引用 `Intl.Segmenter` 分词 + `unicode61`，trigram 仅兜底英文/代码。
- **高频词查询线性变慢**：10 万行 42 ms → 30 万行 130 ms → 必须 df 剪枝（>5% 不单查）+ 180 天时间窗。
- **用户输入直进 MATCH 会抛错**（`build/12`）→ 必须查询构造器：phrase 包裹 + 剥离操作符。
- 性能余量：10 万行召回 ~20–30 ms；写入 87k 行/s；2000×384 重排 1.8 ms。

### 1.4 原理判定（详见 FEASIBILITY.md）

成立：零模型采集、事实/权重分离、中文混合检索（修正后）、注入预算、检索优先训练后置、4 GB 训 0.6B QLoRA（估算 ~1 GB）、防坍缩、可评测、本地可删除。

有条件：小数据微调只学风格（LoRA 学得少也忘得少）；数据重复 ≤4 epoch；防投毒只能降低不能归零（需信任分级 + 隔离 + 检索配额）。

### 1.5 已做出的取舍

- **训练暂缓**：M6 只导出数据集（T8.1–T8.2），不写训练脚本、不装 torch。
- 与 `dsh-stack` 是取代关系，迁移后才删旧库；两者不得同时注入。
- 默认零 API：策展先用规则 + 本地分类器；API 需显式开启并受日预算限制。

## 2. 目标（验收导向）

**总目标**：在 DSH 里提供一个可日常使用的本地记忆插件，召回错误率可接受、注入成本有硬上限、所有结论可溯源、可一键删除且删除被评测验证。

| 里程碑 | WBS | 交付 | 验收命令 | 估算 |
|---|---|---|---|---|
| M0 | WP0+WP1 | 可挂载插件、schema、db、doctor | `node test/run.mjs m0` | 1.7d |
| M1 | WP2+WP3 | 采集、8 类信号、抽取、双时态 | `node test/run.mjs m1` | 2.5d |
| M2 | WP4 | 双 FTS、RRF、profiles、工具召回 | `node test/run.mjs m2` | 1.8d |
| M3 | WP5 前半 | 策展队列、置信度校准 | `node test/run.mjs m3` | 0.7d |
| M4 | WP5 后半 | 240 题 + 4 基线报告 | `node scripts/eval.mjs --all` | 1d |
| M5 | WP6 | 面板、设置、dsh-stack 迁移 | 手动清单 10 项 | 0.8d |
| M6 | WP8 | **仅数据导出** + datasheet | `node scripts/export.mjs --dry-run` | 0.4d |
| M7 | WP7 | 压测、安全、文档、回滚 | 全量测试 | 0.7d |

**完成定义**：日常使用一周注入均值 ≤250 token/轮；240 题相对无记忆提升 ≥10pp；弃答精确率 ≥0.8；删除后评测验证生效；关闭插件与未安装行为一致。

## 3. 范围

**做**：WP0–WP7 + WP8 导出。
**不做**：训练、上传/遥测、修改会话事件、采集/召回路径调模型、与 dsh-stack 双注入、跨设备同步。

## 4. 环境事实（已核实，勿重复探测）

- 工作区：`/home/lime/文档/deepseek-harness/default-workspace`
- 插件目标目录：`dsh-workspace/flywheel/plugin/`
- Node v26.13.1；`node:sqlite` 内置，FTS5/`loadExtension`/`allowExtension` 可用（已验证）
- 硬件：i5-12500H / 15 GiB / RTX 2050 4 GB（CUDA 当前不可用，**不影响本项目**）
- Web profile：`~/.dsh/profiles/web/{package.json,cordis.patch.yml}`，本地插件用 `link:`
- 既有插件：`~/.dsh/local-plugins/dsh-stack`（被取代，迁移见 ARCHITECTURE §14.6）
- 进度文件：`.dsh-handoff/memory-flywheel/PROGRESS.md`

## 5. 注册插件（照抄，先备份）

```bash
cd ~/.dsh/profiles/web && cp package.json package.json.bak-flywheel
# dependencies 增加：
# "@local/dsh-flywheel": "link:/home/lime/文档/deepseek-harness/default-workspace/dsh-workspace/flywheel/plugin"
pnpm install
# cordis.patch.yml 在 stack 行后加：
# - insert:
#     - id: flywheel
#       name: '@local/dsh-flywheel'
#       config: { root: .dsh-flywheel }
systemctl --user restart dsh-web.service
```

插件 `package.json` 需含 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`。

## 6. 进度协议

`.dsh-handoff/memory-flywheel/PROGRESS.md` 固定格式，只写证据：

```markdown
| 里程碑 | 状态 | 验收输出 | 时间 |
|---|---|---|---|
| M0 | done | `node test/run.mjs m0` → 100 events, 0 model calls, restart ok | 12-01 14:20 |
```

- 状态仅 `pending | in_progress | done | blocked`；
- 每个任务完成追加一行 `T4.3 done | hit@5=0.83, p95=41ms`；
- 阻塞写 `blocked` + 需要用户做什么（一句话）+ 已试 3 法；
- 关键结论同时出现在对话回复里，不能只写文件。

## 7. 停止条件

- 需要改 DSH 本体或 profile 之外的用户配置 → 先问；
- 需要联网上传、或开启 API 策展 → 先问；
- M4 报告显示相对 dsh-stack 提升 <5% → 回设计评审，不要硬推；
- 单会话上下文 >15 万 token → 写交接并请用户新开会话。

## 8. 已知坑

- 每次 bash 调用的 `/tmp` 可能不共享：临时文件写工作区。
- `web_fetch` 对 arxiv 常超时：用 `curl https://export.arxiv.org/abs/<id>`。
- `node:sqlite` 是同步 API：>50ms 的查询放后台。
- `ctx.on('session/event')` 的 handler 不能 throw（try/catch 全包）。
- FTS5 查询必须 phrase 包裹，否则用户输入可能抛语法错。
- 插件改动需重启 web 服务（client.js 首次也要）。

## 9. 第一步

```bash
cd /home/lime/文档/deepseek-harness/default-workspace/dsh-workspace/flywheel
node bench/fts-bench.mjs     # 确认与 FEASIBILITY.md 数字一致
# 然后 WBS WP0：doctor、脚手架、注册、冒烟；再 WP1 的 schema.sql
```

先写 `schema.sql` 与 `db.js`，冒烟通过（建库/插入/查询）后再接 `session/event` 钩子。不要一上来写召回。
