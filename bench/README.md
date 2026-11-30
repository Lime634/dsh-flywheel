# Benchmarks

- `fts-bench.mjs` — standalone. SQLite FTS5 Chinese tokenization, 100k/300k row throughput, rerank cost.
  `node bench/fts-bench.mjs` (or `N=300000 node bench/fts-bench.mjs`).
- `capture-bench.mjs`, `db-bench.mjs` — import the plugin implementation (`plugin/src/`), which is not part of this repository yet.
  Kept here to document the measurement method; run them from a full checkout.
- `stress.json` — recorded results of the 100k/300k retrieval stress run (p50/p95 per query).
