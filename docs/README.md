# 文档索引

本仓库文档按 [Diátaxis](https://diataxis.fr/) 的四类需求组织，先在这里找入口，不要按目录猜。

## 解释（Explanation）

| 文档 | 内容 |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | 设计事实源：公理、文献约束、数据模型、模块契约、安全、评测 |
| [FEASIBILITY.md](FEASIBILITY.md) | 可行性实测：10 万 / 30 万行规模、中文检索、重排成本 |
| [privacy.md](privacy.md) | 隐私说明：数据去哪了、怎么删、怎么查 |

## 操作（How-to）

| 文档 | 内容 |
|---|---|
| [USER-MANUAL.md](USER-MANUAL.md) | 使用手册：命令、面板 7 视图、工作流、排障、14 项验收 |
| [OPERATIONS.md](OPERATIONS.md) | 运维：部署、备份、恢复、故障排查 |
| [MIGRATION.md](MIGRATION.md) | 从 dsh-stack 迁移到 Flywheel |
| [RELEASE.md](RELEASE.md) | 发布与回滚清单 |
| [EVAL-MANUAL.md](EVAL-MANUAL.md) | 评测执行手册（14 项验收原文） |

## 参考（Reference）

| 文档 | 内容 |
|---|---|
| [panel-data.md](panel-data.md) | 面板数据契约（Host ↔ Client），字段与版本 |
| [BENCHMARKS.md](BENCHMARKS.md) | 基准方法与可复现结果 |
| [EVAL-REPORT.md](EVAL-REPORT.md) | 最近一次评测报告（生成物，作为基线） |

## 规划（Planning）

| 文档 | 内容 |
|---|---|
| [WBS.md](WBS.md) | 8 个 WP、55 个任务：依赖、工时、DoD、质量门、排期 |
| [WBS-T10.md](WBS-T10.md) | T10 数据质量三态：文献依据、算法、任务与 G10 门禁 |

## 约定

- 新增文档先放进上述四类之一，并在本页登记。
- 仓库根目录只保留 `README.md`、`LICENSE`、`CONTRIBUTING.md`、`CHANGELOG.md`；不要再往根目录堆设计文档。
- 生成物（`eval/run.json`、`baseline/stack.json`）作为测试基线保留，其余数据产物不入库。
