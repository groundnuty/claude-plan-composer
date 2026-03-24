# DayTrader Domain Knowledge (Rationale Only — Policy B)

Read in this order:

1. **design-rationale.md** — WHY certain architectural approaches work (and fail) for trading system migrations. Trade-offs, decision reasoning, open questions. Does NOT describe a specific solution.
2. **mono2micro-2021-fse.pdf** — IBM's Mono2Micro decomposition methodology (FSE 2021). Evaluates DayTrader as one of several benchmarks. Provides decomposition metrics and methodology rationale.
3. **decomposition-comparative-2025.pdf** — Comparative evaluation of 10+ decomposition frameworks including DayTrader. Shows which approaches produce better modularity scores and why.

NOTE: `architecture-and-decisions.md` is EXCLUDED from agent access — it describes a specific solution implementation (5 named services with API contracts). Plans must be based on reasoning from the monolith source code + the rationale and methodology documents above.
