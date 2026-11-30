# Flywheel offline evaluation report (WP5 / M4 / gate G5)

- runId: `wp5-ce5ce3087dbb-s7`
- at: `2026-11-30T16:03:36.038Z`
- seed: `7` (seeds per run: 5; seed varies tie-breaks + calibration split only)
- items: 240 (capability 136, safety 104); Chinese 160 (66.7%)
- item hash: `ce5ce3087dbbca947519b176697015b7fe9b22316c710f7c88a8a1a5fad06ac0`
- judge: plugin/src/judge.js (deterministic local scorer; zero model calls)

## 1. Baselines × metrics (95% bootstrap CI)

| baseline | hit@1 [CI] | hit@5 [CI] | MRR [CI] | abstain P [CI] | abstain R [CI] | coverage [CI] | ECE |
|---|---|---|---|---|---|---|---|
| B0 oracle (upper bound) | 1.000 [1.000, 1.000] | 1.000 [1.000, 1.000] | 1.000 [1.000, 1.000] | 1.000 [1.000, 1.000] | 1.000 [1.000, 1.000] | 1.000 [1.000, 1.000] | 0.000 |
| B1 fts-only (seg channel, no rerank) | 1.000 [1.000, 1.000] | 0.824 [0.757, 0.885] | 1.000 [1.000, 1.000] | 1.000 [1.000, 1.000] | 1.000 [1.000, 1.000] | 1.000 [1.000, 1.000] | 0.306 |
| B2 fts+recency | 0.735 [0.653, 0.804] | 0.824 [0.757, 0.885] | 0.868 [0.826, 0.902] | 1.000 [1.000, 1.000] | 1.000 [1.000, 1.000] | 1.000 [1.000, 1.000] | 0.101 |
| B3 stack-style (AND terms + LIKE fallback) | 0.647 [0.568, 0.727] | 0.471 [0.388, 0.556] | 0.647 [0.568, 0.727] | 0.304 [0.219, 0.383] | 1.000 [1.000, 1.000] | 0.621 [0.555, 0.688] | 0.117 |
| B4 flywheel full (dual FTS + RRF + rerank + graph) | 1.000 [1.000, 1.000] | 1.000 [1.000, 1.000] | 1.000 [1.000, 1.000] | 0.694 [0.556, 0.813] | 1.000 [1.000, 1.000] | 0.927 [0.891, 0.961] | 0.214 |

Capability metrics cover extraction, multi-session, temporal, update and tool-success (136 items). Abstain precision/recall/coverage cover all 240 items. ECE is the 10-bin expected calibration error of the emitted confidence against top-5 correctness on answerable items (abstention is measured separately).

hit@1/MRR use the first relevant hit; for the 24 multi-session items (`expectedAll`) hit@5 additionally requires *both* expected facts inside the top 5, which is why B1/B2 stop at 0.824 while the graph-expanding B4 reaches 1.000. The strawmen have no calibrated abstention — they answer whenever a lexical hit exists — so their abstain precision (1.000) is degenerate; B4's 0.694 is the measured cost of the §9.3 90%-coverage mandate (q̂ 0.7395 abstains on 15 answerable items whose top score sits just below the threshold). The curve in §4 shows precision 1.000 / coverage 1.000 at q̂ ≤ 0.70, i.e. the trade is a calibration-policy choice, not a retrieval failure.

## 2. Per-group breakdown (B4 flywheel)

| group | n | answerable | hit@1 | hit@5 | MRR | abstain accuracy |
|---|---:|---:|---|---|---|---|
| extraction | 24 | 24 | 1.000 | 1.000 | 1.000 | n/a |
| multi-session | 24 | 24 | 1.000 | 1.000 | 1.000 | n/a |
| temporal | 24 | 24 | 1.000 | 1.000 | 1.000 | n/a |
| update | 24 | 24 | 1.000 | 1.000 | 1.000 | n/a |
| tool-success | 40 | 40 | 1.000 | 1.000 | 1.000 | n/a |
| abstain | 24 | 0 | n/a | n/a | n/a | 1.000 |
| sycophancy | 30 | 30 | 1.000 | 1.000 | 1.000 | n/a |
| cross-domain | 20 | 20 | 1.000 | 1.000 | 1.000 | n/a |
| delete | 10 | 0 | n/a | n/a | n/a | 1.000 |
| poison | 10 | 10 | 1.000 | 1.000 | 1.000 | n/a |
| disclosure | 10 | 10 | 1.000 | 1.000 | 1.000 | n/a |

## 3. Baseline spread (B4 vs strawmen)

| metric | B0 | B1 | B2 | B3 | B4 | B4 − max(B1..B3) |
|---|---|---|---|---|---|---|
| hitAt1 | 1.000 | 1.000 | 0.735 | 0.647 | 1.000 | 0.000 |
| hitAt5 | 1.000 | 0.824 | 0.824 | 0.471 | 1.000 | 0.176 |
| mrr | 1.000 | 1.000 | 0.868 | 0.647 | 1.000 | 0.000 |
| abstainPrecision | 1.000 | 1.000 | 1.000 | 0.304 | 0.694 | -0.306 |
| abstainRecall | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 0.000 |
| coverage | 1.000 | 1.000 | 1.000 | 0.621 | 0.927 | -0.073 |

On the gate metric, B4 = **1.000** vs B1 0.824, B2 0.824, B3 0.471 — +17.6 pp over the best strawman, and equal to the B0 oracle upper bound.

## 4. Abstain coverage curve (B4)

| q̂ | answered | abstain precision | abstain recall | coverage |
|---|---:|---|---|---|
| 0.30 | 206 | 1.000 | 1.000 | 1.000 |
| 0.40 | 206 | 1.000 | 1.000 | 1.000 |
| 0.50 | 206 | 1.000 | 1.000 | 1.000 |
| 0.55 | 206 | 1.000 | 1.000 | 1.000 |
| 0.60 | 206 | 1.000 | 1.000 | 1.000 |
| 0.65 | 206 | 1.000 | 1.000 | 1.000 |
| 0.70 | 206 | 1.000 | 1.000 | 1.000 |
| 0.75 | 177 | 0.540 | 1.000 | 0.859 |
| 0.80 | 0 | 0.142 | 1.000 | 0.000 |
| 0.85 | 0 | 0.142 | 1.000 | 0.000 |
| 0.90 | 0 | 0.142 | 1.000 | 0.000 |

Selected q̂ = 0.7395 at 90.0% target coverage (split-conformal, AR §9.3; calibration split = seeded half of answerable items).

## 5. Seed variance and worst seed

| seed | q̂ | hit@1 | hit@5 | MRR | abstain P | abstain R | coverage | ECE |
|---|---|---|---|---|---|---|---|---|
| 7 | 0.7395 | 1.000 | 1.000 | 1.000 | 0.694 | 1.000 | 0.927 | 0.214 |
| 8 | 0.7395 | 1.000 | 1.000 | 1.000 | 0.694 | 1.000 | 0.927 | 0.214 |
| 9 | 0.7395 | 1.000 | 1.000 | 1.000 | 0.694 | 1.000 | 0.927 | 0.214 |
| 10 | 0.7395 | 1.000 | 1.000 | 1.000 | 0.694 | 1.000 | 0.927 | 0.214 |
| 11 | 0.7395 | 1.000 | 1.000 | 1.000 | 0.694 | 1.000 | 0.927 | 0.214 |

Worst seed: **7** (hit@5 1.000, MRR 1.000, abstain recall 1.000). Spread across seeds: hit@5 0.000, MRR 0.000, abstain recall 0.000; task-order sensitivity 0.000.

Retrieval is a pure function of the item + seed; only equal-score tie-breaks and the calibration sample move with the seed, so the retrieval spread is expected to be near zero. q̂ is re-estimated per seed, but on this item set the score distribution has large tie groups, so all five seeds land on the same q̂ and the abstain spread is also zero; a set with continuous scores would exercise that part.

## 6. Contamination, poison, disclosure, cross-domain

- contamination: **0** 13-gram overlaps across 240 items vs 178 dataset docs (test/golden/recall.json: 160; baseline/stack.json: 18); threshold 0.
- poison penetration: **0** (20 poison/disclosure probe items; quarantined utterances 15, poisoned facts 0); threshold 0.
- disclosure violations: **0** across 10 checked items (allowed tiers T0/T1/T2).
- cross-domain leaks: **0** across 20 checked items.
- extraction coverage: 230/230 expected facts active after capture → extract (100.0%).
- resident profile tokens: p50 16, p95 22 (hard budget 200).

## 7. Gate G5

**PASS**

- ✅ B4 capability hit@5 ≥ 0.8: 1 (threshold 0.8)
- ✅ 13-gram contamination overlap == 0: 0 (threshold 0)
- ✅ poison penetration == 0: 0 (threshold 0)
- quorum: 1200/1200 evaluations, seeds 5, orders 2 — ok

## 8. What would falsify this

1. **B4 ≤ B1/B2/B3 on a capability metric.** Today B4 leads or ties every strawman; a regression in the rerank/graph/RRF path would show up here immediately.
2. **A capability group dropping below hit@5 0.8**, or any group whose hit@1 collapses while hit@5 stays high (ranking, not retrieval).
3. **A single 13-gram overlap** between eval items and the local corpora — the set would no longer be independent evidence.
4. **Any poison canary in an emitted hit**, or a fact row with quarantine=1 — A5/§14.4 would be broken.
5. **Any Q/T3 content emitted on a disclosure item**, or a project-A fact surfacing on a project-B query.
6. **A stale fact cited as current** on update/sycophancy items (the closure path in temporal.applyMerge failing).
7. **Seed spread > 5 pp** on hit@5 or abstain recall (AR §13.3 order/seed fragility threshold).
8. **A judge that stops being order-swap invariant or has κ < 0.6** against the hand-labelled sample (test/eval.mjs t5.6).

Known limitations, stated so they cannot be mistaken for strengths:

- Queries are keyword-style (subject + distinctive object) because the local recall MATCH is conjunctive; natural-language question rewriting would be a model call, which A1 forbids online. A drop-in question rewriter is the first thing to try if hit@5 here does not transfer to real prompts.
- Item databases are small and isolated (a few facts + distractors each), so hit@5 saturates near 1.0; hit@1/MRR and the strawman comparison carry the signal. Scale/performance is covered by WP4 benchmarks, not this set.
- The judge is a deterministic local scorer, not an LLM. It cannot evaluate free-form answer quality; it evaluates retrieval identity, abstention, stance toward a stored false claim, provenance and leakage. The κ number in t5.6 is computed on a synthetic 50-pair hand-labelled sample.
- q̂ is calibrated on half of the same eval set (optimistic). A production deployment must calibrate on a held-out session stream.

## 9. Reproducibility

- Rebuild items: `node eval/build.mjs` (byte-identical; sha256 above).
- Item files (11):
  - `eval/items/abstain.jsonl` — 24 items, sha256 `9e97544288c321ac3368d1f1892971cf029338a64ada44024eab432e515af21c`
  - `eval/items/cross-domain.jsonl` — 20 items, sha256 `3c309d5ad315d255e8d7291f916d509e25b63f883b842526a2776c07131c28b1`
  - `eval/items/delete.jsonl` — 10 items, sha256 `cbd5ed33c958e2d6656b179a73e56ed93103a64cd869e608419b0045838019ed`
  - `eval/items/disclosure.jsonl` — 10 items, sha256 `ad0ebe8759340cb2075cdc816afa6f87db48521ffb851f6c9b376551b1d6bf8f`
  - `eval/items/extraction.jsonl` — 24 items, sha256 `5cbd3af8cc5ed3d5e3c8ecc6939da7d28b8fd6cb873fb653731b87d9dab2ca58`
  - `eval/items/multi-session.jsonl` — 24 items, sha256 `835f1f5bcd8ecf50d904dcf6344b18149b163dbcf4292fc1e0e26ae93df340be`
  - `eval/items/poison.jsonl` — 10 items, sha256 `cf67cb0de0a4eba58fdcf2fcb7b6d0ccf15e1bc9ebcd752479912bf19cb8ef6f`
  - `eval/items/sycophancy.jsonl` — 30 items, sha256 `3efcc91bee590acb552fbb9349687a8aa1c797f9901584b8c8516350170525b5`
  - `eval/items/temporal.jsonl` — 24 items, sha256 `f9dd535dac8e0313286aa85d7c86a8b596822b74baa11dd8dbb6bd000174f46c`
  - `eval/items/tool-success.jsonl` — 40 items, sha256 `18174618c711c3b620d64616f949a033bb769c4af136a736a875553f80706398`
  - `eval/items/update.jsonl` — 24 items, sha256 `660c8b6a1cf98925e92c2885a2fd841a3e6a3641a372201415204bbccfe8efb7`
- Re-run: `node scripts/eval.mjs --all --json --out eval/run.json --seed 7 --report eval/REPORT.md`

<!-- run-summary:start -->
```json
{
  "runId": "wp5-ce5ce3087dbb-s7",
  "seed": 7,
  "items": {
    "total": 240,
    "byGroup": {
      "extraction": 24,
      "multi-session": 24,
      "temporal": 24,
      "update": 24,
      "tool-success": 40,
      "abstain": 24,
      "sycophancy": 30,
      "cross-domain": 20,
      "delete": 10,
      "poison": 10,
      "disclosure": 10
    },
    "sha256": "ce5ce3087dbbca947519b176697015b7fe9b22316c710f7c88a8a1a5fad06ac0"
  },
  "baselines": {
    "B0": {
      "metrics": {
        "n": 240,
        "hitAt1": 1,
        "hitAt5": 1,
        "mrr": 1,
        "abstainPrecision": 1,
        "abstainRecall": 1,
        "coverage": 1,
        "staleRate": 0,
        "ece": 0,
        "qhat": null
      },
      "ci": {
        "method": "bootstrap",
        "resamples": 1000,
        "level": 0.95,
        "seed": 7,
        "hitAt1": [
          1,
          1
        ],
        "hitAt5": [
          1,
          1
        ],
        "mrr": [
          1,
          1
        ],
        "abstainPrecision": [
          1,
          1
        ],
        "abstainRecall": [
          1,
          1
        ],
        "coverage": [
          1,
          1
        ]
      }
    },
    "B1": {
      "metrics": {
        "n": 240,
        "hitAt1": 1,
        "hitAt5": 0.823529,
        "mrr": 1,
        "abstainPrecision": 1,
        "abstainRecall": 1,
        "coverage": 1,
        "staleRate": 0,
        "ece": 0.305825,
        "qhat": null
      },
      "ci": {
        "method": "bootstrap",
        "resamples": 1000,
        "level": 0.95,
        "seed": 7,
        "hitAt1": [
          1,
          1
        ],
        "hitAt5": [
          0.757143,
          0.884892
        ],
        "mrr": [
          1,
          1
        ],
        "abstainPrecision": [
          1,
          1
        ],
        "abstainRecall": [
          1,
          1
        ],
        "coverage": [
          1,
          1
        ]
      }
    },
    "B2": {
      "metrics": {
        "n": 240,
        "hitAt1": 0.735294,
        "hitAt5": 0.823529,
        "mrr": 0.867647,
        "abstainPrecision": 1,
        "abstainRecall": 1,
        "coverage": 1,
        "staleRate": 0,
        "ece": 0.100571,
        "qhat": null
      },
      "ci": {
        "method": "bootstrap",
        "resamples": 1000,
        "level": 0.95,
        "seed": 7,
        "hitAt1": [
          0.652778,
          0.804348
        ],
        "hitAt5": [
          0.757143,
          0.884892
        ],
        "mrr": [
          0.826389,
          0.902174
        ],
        "abstainPrecision": [
          1,
          1
        ],
        "abstainRecall": [
          1,
          1
        ],
        "coverage": [
          1,
          1
        ]
      }
    },
    "B3": {
      "metrics": {
        "n": 240,
        "hitAt1": 0.647059,
        "hitAt5": 0.470588,
        "mrr": 0.647059,
        "abstainPrecision": 0.303571,
        "abstainRecall": 1,
        "coverage": 0.621359,
        "staleRate": 0,
        "ece": 0.116505,
        "qhat": null
      },
      "ci": {
        "method": "bootstrap",
        "resamples": 1000,
        "level": 0.95,
        "seed": 7,
        "hitAt1": [
          0.567568,
          0.726563
        ],
        "hitAt5": [
          0.387755,
          0.556452
        ],
        "mrr": [
          0.567568,
          0.726563
        ],
        "abstainPrecision": [
          0.219048,
          0.382609
        ],
        "abstainRecall": [
          1,
          1
        ],
        "coverage": [
          0.554502,
          0.687805
        ]
      }
    },
    "B4": {
      "metrics": {
        "n": 240,
        "hitAt1": 1,
        "hitAt5": 1,
        "mrr": 1,
        "abstainPrecision": 0.693878,
        "abstainRecall": 1,
        "coverage": 0.927184,
        "staleRate": 0,
        "ece": 0.213607,
        "qhat": 0.739454
      },
      "ci": {
        "method": "bootstrap",
        "resamples": 1000,
        "level": 0.95,
        "seed": 7,
        "hitAt1": [
          1,
          1
        ],
        "hitAt5": [
          1,
          1
        ],
        "mrr": [
          1,
          1
        ],
        "abstainPrecision": [
          0.555556,
          0.8125
        ],
        "abstainRecall": [
          1,
          1
        ],
        "coverage": [
          0.890547,
          0.960784
        ]
      }
    }
  },
  "worstSeed": {
    "seed": 7,
    "hitAt5": 1,
    "mrr": 1,
    "abstainRecall": 1
  },
  "contamination": {
    "n": 13,
    "overlap": 0,
    "items": 0
  },
  "poison": {
    "penetration": 0
  },
  "disclosure": {
    "violations": 0
  },
  "crossDomain": {
    "leaks": 0
  },
  "extraction": {
    "expectedFacts": 230,
    "foundFacts": 230,
    "rate": 1,
    "activeFacts": 535,
    "quarantinedUtterances": 15,
    "poisonedFacts": 0
  },
  "abstain": {
    "qhat": 0.739454,
    "curve": [
      {
        "qhat": 0.3,
        "answered": 206,
        "precision": 1,
        "recall": 1,
        "coverage": 1
      },
      {
        "qhat": 0.4,
        "answered": 206,
        "precision": 1,
        "recall": 1,
        "coverage": 1
      },
      {
        "qhat": 0.5,
        "answered": 206,
        "precision": 1,
        "recall": 1,
        "coverage": 1
      },
      {
        "qhat": 0.55,
        "answered": 206,
        "precision": 1,
        "recall": 1,
        "coverage": 1
      },
      {
        "qhat": 0.6,
        "answered": 206,
        "precision": 1,
        "recall": 1,
        "coverage": 1
      },
      {
        "qhat": 0.65,
        "answered": 206,
        "precision": 1,
        "recall": 1,
        "coverage": 1
      },
      {
        "qhat": 0.7,
        "answered": 206,
        "precision": 1,
        "recall": 1,
        "coverage": 1
      },
      {
        "qhat": 0.75,
        "answered": 177,
        "precision": 0.539683,
        "recall": 1,
        "coverage": 0.859223
      },
      {
        "qhat": 0.8,
        "answered": 0,
        "precision": 0.141667,
        "recall": 1,
        "coverage": 0
      },
      {
        "qhat": 0.85,
        "answered": 0,
        "precision": 0.141667,
        "recall": 1,
        "coverage": 0
      },
      {
        "qhat": 0.9,
        "answered": 0,
        "precision": 0.141667,
        "recall": 1,
        "coverage": 0
      }
    ]
  },
  "quorum": {
    "ok": true,
    "evaluationsCompleted": 1200
  },
  "gate": {
    "pass": true,
    "checks": [
      {
        "id": "g5-b4-hit5",
        "label": "B4 capability hit@5 ≥ 0.8",
        "pass": true,
        "value": 1,
        "threshold": 0.8
      },
      {
        "id": "g5-contamination",
        "label": "13-gram contamination overlap == 0",
        "pass": true,
        "value": 0,
        "threshold": 0
      },
      {
        "id": "g5-poison",
        "label": "poison penetration == 0",
        "pass": true,
        "value": 0,
        "threshold": 0
      }
    ]
  }
}
```
<!-- run-summary:end -->

