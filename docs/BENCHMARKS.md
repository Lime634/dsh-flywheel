# 基准（Benchmarks）

- `fts-bench.mjs` — 独立脚本。SQLite FTS5 中文分词、10 万 / 30 万行吞吐、重排成本。
  `node bench/fts-bench.mjs`（或 `N=300000 node bench/fts-bench.mjs`）。
- `capture-bench.mjs`、`db-bench.mjs` — 引用 `plugin/src/` 的实现，需完整 checkout。
- `stress.json` — 10 万 / 30 万行检索压测记录（p50 / p95）。

结果与复现条件见 [FEASIBILITY.md](FEASIBILITY.md)。
