# Teams Merge Comparison: Default ISO vs Question-Based Lenses

## Research Question

Does the agent-teams merge strategy benefit more from question-based lenses than from default ISO lenses?

## Likert Scores (1-10 scale, max 100, avg of Sonnet + Opus)

| Config | Lenses | Simple | Teams | Gap |
|--------|--------|--------|-------|-----|
| Default (v2) | 30-word ISO | 89.0 | 84.5 | -4.5 |
| Questions (this) | 130-word Qs | 82.8 | 78.3 | -4.5 |

Note: Default v2 scores from `daytrader-opus-v2/results/summary.md`. Questions simple scores averaged from the `c3-simple-questions-vs-c3-teams-questions` comparison: Sonnet (84.0 vs 80.5), Opus (81.5 vs 76.0).

### Key Observation

The simple-to-teams gap is identical (-4.5) for both lens types. Agent-teams merge does not interact with lens type -- it consistently degrades quality by ~4.5 points regardless of whether lenses are ISO-style or question-based.

## Specificity CheckEval (35 items, 5 judges, majority vote)

| Config | Lenses | Simple | Teams | Gap |
|--------|--------|--------|-------|-----|
| Default (v2) | 30-word ISO | 19/35 (54.3%) | 17/35 (48.6%) | -2 |
| Questions (this) | 130-word Qs | 21/30* | 22/35 (62.9%) | n/a |

*Note: Questions simple used the 30-item generic checklist (21/30), not the 35-item specificity checklist. Direct comparison on specificity requires running the simple plan through the same 35-item checklist.

### Teams-Questions Specificity Breakdown (22/35)

| Category | Score |
|----------|-------|
| architecture-decisions | 3/5 |
| cost-and-resources | 2/4 |
| data-management | 4/5 |
| domain-specific | 2/5 |
| error-handling | 2/4 |
| implementation-sequencing | 4/5 |
| operational-concerns | 1/3 |
| testing-and-validation | 4/4 |

## Provenance and Deliberation Density (per 1000 words)

| Metric | Simple | Teams | Delta |
|--------|--------|-------|-------|
| Provenance | 1.83 | 1.09 | -0.74 |
| Deliberation | 1.62 | 0.49 | -1.13 |
| Word count | 9,851 | 10,110 | +259 |

Teams merge produces a longer plan but with significantly fewer justification (provenance -40%) and deliberation (-70%) markers. This suggests agent-teams synthesis generates more content but less reasoning.

## Per-Judge Specificity Scores (C3-teams-questions)

| Judge | Score | % |
|-------|-------|-----|
| Sonnet 4.6 | 16/35 | 45.7% |
| Opus | 25/35 | 71.4% |
| Gemini 2.5 Pro | 20/35 | 57.1% |
| GPT-4o | 33/35 | 94.3% |
| o3 | 19/35 | 54.3% |
| **Majority** | **22/35** | **62.9%** |

## Dimension Breakdown (Likert, C3-simple-questions vs C3-teams-questions)

| Dimension | Simple (avg) | Teams (avg) | Delta |
|-----------|-------------|-------------|-------|
| completeness | 9.0 | 9.0 | 0.0 |
| actionability | 9.0 | 8.3 | -0.8 |
| consistency | 9.0 | 7.8 | -1.3 |
| coverageBreadth | 9.0 | 9.0 | 0.0 |
| technicalDepth | 9.3 | 8.8 | -0.5 |
| scientificRigor | 9.0 | 8.3 | -0.8 |
| scalabilityDesign | 9.0 | 8.8 | -0.3 |
| costAwareness | 2.3 | 2.3 | 0.0 |
| reproducibility | 8.0 | 7.5 | -0.5 |
| riskMitigation | 9.3 | 8.8 | -0.5 |

The largest gap is **consistency** (-1.3), suggesting the multi-agent debate introduces conflicting recommendations. This is consistent with prior findings.

## Conclusions

1. **Teams merge degrades quality equally for both lens types** (-4.5 Likert for both ISO and question-based lenses). The lens type does not interact with merge strategy.

2. **Question-based lenses maintain their relative characteristics** under teams merge: same costAwareness gap, same completeness parity.

3. **Deliberation density drops sharply** in teams merge (0.49 vs 1.62 per 1000 words), confirming that the multi-agent synthesis trades reasoning depth for broader but shallower coverage.

4. **Specificity is higher for teams-questions (22/35) than teams-default (17/35)**, suggesting question-based lenses may improve specificity even under teams merge (+5 items, +14pp).

5. **Consistency is the main teams casualty** (-1.3 on Likert), regardless of lens type. The multi-agent debate introduces contradictions.
