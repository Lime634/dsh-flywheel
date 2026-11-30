# dsh-flywheel

Local-first long-term memory for **DeepSeek Harness** (DSH).

- **Zero online model calls** for capture and recall — one SQLite file on your disk.
- **Brief (handover package)** vs **Dataset (training set)** are separate outputs.
- Hard token budgets on injection; bilingual (zh/en) FTS recall.
- A/B/C/D data-quality tiers and auditable export.

## Install

```sh
dsh plugin --profile web add dsh-flywheel
```

Restart DSH Web after installation. Then use `/flywheel` in a session, or open the
**记忆飞轮 / Flywheel** tab in the right sidebar.

## Links

- Repository: https://github.com/Lime634/dsh-flywheel
- Docs: https://github.com/Lime634/dsh-flywheel/tree/main/docs
- License: MIT
