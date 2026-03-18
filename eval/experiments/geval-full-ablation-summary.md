## G-Eval Full Ablation (/20)

Per-dimension scoring (coherence + consistency + relevance + specificity, 1-5 each).
Judge: claude-sonnet-4-20250514, maxTurns=1, no tools.

| Task | C0 | C3-holistic | C3 | C4 | C5 |
|------|-----|------------|-----|-----|-----|
| DayTrader | 20 | 17 | 20 | 19 | 20 |
| STAR | 20 | 20 | 20 | 19 | 20 |
| DeepFRI | 19 | 18 | 20 | 19 | 19 |

| **Mean** | 19.7 | 18.3 | 20.0 | 19.0 | 19.7 |

### Condition Key

| Condition | Description |
|-----------|-------------|
| C0 | Single-shot baseline (no lenses, no merge) |
| C3-holistic | Multi-lens generate + holistic merge (no per-dimension decomposition) |
| C3 | Multi-lens generate + per-dimension merge |
| C4 | C3 + pre-merge quality gate |
| C5 | C4 + post-merge verification + retention verification |

