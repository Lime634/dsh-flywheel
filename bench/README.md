# Benchmarks

- `fts-bench.mjs` — standalone: SQLite FTS5 Chinese tokenization, 100k/300k row throughput, rerank cost.
  `node bench/fts-bench.mjs` (or `N=300000 node bench/fts-bench.mjs`).
- `db-bench.mjs` — imports the plugin implementation (`plugin/src/`), which is not part of this repository yet.
  It is kept here to document the measurement method; run it from a full checkout.
