# Flywheel — 本地记忆飞轮

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）用的本地长期记忆插件：**在线零模型调用的采集与召回，离线可预算的策展，严格预算的注入，可审计的导出。**

数据只落在本机一个 SQLite 文件里；不联网、不遥测、不调用模型。

## 状态

- 版本 `0.3.2`，schema `v5`
- 测试 `391/391`
- 两种输出分离：**Brief**（交接包，人/AI 可读）+ **Dataset**（训练集，机器可读）；`C/D` 档只作可检索的 Reference

## 它做什么

- **采集**：`session/event` 钩子把会话事件变成指针行 + 确定性标签，不复制消息正文
- **存储**：单文件 SQLite（WAL），双时态事实，每条结论都能回答"谁、何时、哪个 session 的哪条 seq"
- **召回**：中文分词 FTS + trigram 双索引、RRF 融合、2 跳图扩展、特征重排、MMR、conformal 弃答——全程本地确定性代码
- **注入**：硬预算（常驻 ≤200 token、工具召回 ≤400、触发卡 ≤3），超预算整卡丢弃
- **导出**：JSONL 数据集 + datasheet，逐行 `quality` / `role` / `source_ref`，可再导入

## 快速开始

需要 **Node 26**（内置 `node:sqlite`，FTS5）。无外部依赖。

```bash
git clone https://github.com/Lime634/dsh-flywheel.git
cd dsh-flywheel
node test/run.mjs --all          # 391 项
node test/run.mjs m0             # 只跑骨架
```

挂载到 DSH：

```bash
dsh plugin --profile web add dsh-flywheel
```

安装后重启 DSH Web。开发时可改用 `link:` 指向本仓库 `plugin/`。详细步骤见 [docs/USER-MANUAL.md](docs/USER-MANUAL.md)。

## 仓库结构

| 路径 | 内容 |
|---|---|
| `plugin/` | DSH 插件本体（Host + Client） |
| `scripts/` | 运维与迁移脚本（doctor / import / migrate / eval） |
| `test/` | 391 项回归测试与 golden fixtures |
| `eval/` | 评测题库（11 类）与 harness；`run.json` 为报告基准 |
| `train/` | 数据集导出器与 datasheet 模板 |
| `bench/` | 可复现基准（中文检索、规模、重排） |
| `baseline/` | dsh-stack 行为基线快照 |
| `docs/` | 设计、手册、运维、参考文档（入口见 [docs/README.md](docs/README.md)） |

## 文档

从 [docs/README.md](docs/README.md) 开始。最常看的几篇：

- [使用手册](docs/USER-MANUAL.md) — 命令、面板 7 视图、工作流、排障
- [架构设计](docs/ARCHITECTURE.md) — 公理、数据模型、模块契约、安全、评测
- [隐私说明](docs/privacy.md) — 数据去哪了、怎么删、怎么查

## 质量与测试

```bash
node test/run.mjs --all     # 全部
node test/run.mjs ui        # 面板契约
node test/run.mjs t10.1     # 单套件
```

## 规划

详细 WBS、验收清单与测试过程记录属于内部工件，不随仓库发布；变更历史见 [CHANGELOG.md](CHANGELOG.md)，后续方向在 issue 中讨论。

## 许可

[MIT](LICENSE)。第三方组件与字体许可见插件目录内声明。
