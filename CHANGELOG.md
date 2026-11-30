# Changelog

本文件格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [0.5.1] - 2026-12-01

### Fixed

- 召回 rerank 增加 quality/provenance 先验与 T3 低信任惩罚；junk/D 直接不进入注入
- 修复 T3 推断碎片（如 github 出口那条）排在 authored A/B 事实前面的问题；`recall github` 现在 A 级 GitHub 规则排前
- 更新 eval 基线（rerank 权重 bm25 0.25 / cos 0.20 / quality 0.10）

## [0.5.0] - 2026-12-01

### Changed

- 质量模型升级到 schema v6：新增 `quality_score`（0–1 连续分）与 `provenance`（authored / observed / reference / junk）两轴；A–D 作为展示层派生值保留
- A/B 门槛不再按“像不像文章”判断：手写 notes 为 A；有动词、来源可追溯、非碎片的 observed 事实可进 B；dsh-stack 导入标题/索引强制 C/reference；抽取残渣 D/junk
- 短原子事实不再一刀切降 C；训练集与面板使用同一套 tier gate
- 迁移 v6 会为存量事实回填 score/provenance 并重算 tier

## [0.4.1] - 2026-12-01

### Fixed

- 面板不再在 Host 侧截断：`items` / `recent` 返回全量；检索和训练集列表每页 50 条，尾部提供「加载更多」与「全部」按钮
- 空检索结果不再只显示最近 20 条，改为全量列表

## [0.4.0] - 2026-12-01

### Changed

- 面板收敛为三个 tab：**检索与召回**（最前，合并最近召回）、**训练集**、**设置**；移除概览、画像、交接包三个 prompt-engineering 视图
- 概览的库规模统计并入训练集顶部；最近召回不再单独占 tab
- 画像不再作为面板功能；常驻注入默认关闭，画像种子事实清空
- 训练集质量门槛：短句（<40 字）不再评为 A/B，只留作 Reference，不进入训练集

## [0.3.3] - 2026-12-01

### Fixed

- `/flywheel curate` 完成后自动重写 `panel.json`；右栏画像/交接包/训练集不再停留在策展前的旧快照

## [0.3.2] - 2026-12-01

### Changed

- 画像编译加质量门槛：只收 quality A/B、confidence ≥ 0.8，`source_kind` 增加 `note`（A 档手写笔记可进画像）
- 画像拒绝表格/代码碎片（`|`、`object:`、`depends_on:`、`uses:`、括号、`**`、超长/过短对象），槽位分类只看 subject + object
- 笔记渲染去掉 `notes:<hash> note:` 前缀和「约束：/风格：」标签，节省槽位 token

## [0.3.1] - 2026-12-01

### Changed

- npm 包名改为 `dsh-flywheel`，发布到 npm（`dsh plugin --profile web add dsh-flywheel`）；仓库内 `@local/dsh-flywheel` 引用同步更新
- 增加 `plugin/README.md`、`plugin/LICENSE` 与 npm 元数据（license、repository、keywords）

### Removed

- `/restart` 拆分为独立插件 [`dsh-restart-cmd`](https://github.com/Lime634/dsh-restart-cmd)（v0.1.0）；飞轮只保留记忆相关命令，重启逻辑与安装方式见该仓库。

## [0.3.0] - 2026-12-01

### Added

- 数据质量三态：`A` 笔记 / `B` 段落进 Brief + Dataset，`C` 索引与 `D` 垃圾只进 Reference（可检索、默认不导出）
- `scripts/import-notes.mjs`：把 `notes.md` 的 `- [日期] 句子` 导入为 `authored/A`
- 面板：质量摘要、A/B/C/D 过滤、`quality`/`role` 徽章、Brief 的 A/B 计数与 C 计数
- `CHANGELOG.md`、`CONTRIBUTING.md`、`docs/README.md` 文档索引

### Changed

- Brief 只取 `authored + A/B`，标题类 `C` 不再进入交接包
- 导出管线加入 near-dup、PII、role gate、配额与 eval 13-gram 防污染
- 根目录文档收进 `docs/`，仓库根只留 README / LICENSE / 贡献与变更记录

### Fixed

- `migrate-quality` 不再把显式 `A/B` 降级；503 条 dsh-stack 索引统一 `C/reference`
- 面板「可导出质量」只统计 A/B 可导出行，避免与「低质 C+D」计数互相矛盾

## [0.2.0] - 2026-11-29

### Added

- Brief（交接包）与 Dataset（训练集）两种输出分离
- 面板 7 视图：概览 / 交接包 / 训练集 / 画像 / 检索 / 最近召回 / 设置
- `train/export.mjs` 八段式导出管线与 datasheet

## [0.1.0] - 2026-11-24

### Added

- 初始插件：采集、双时态事实、FTS 召回、硬预算注入、`/flywheel` 命令、doctor
