# Shannon Entropy Normalization for Diversity Composite Score

**Date**: 2026-03-14
**Context**: Feature I2 (Diversity Thermostat) — combining Jaccard distance and Shannon entropy into a 0-1 composite score for low-diversity detection.

## 1. How Should Shannon Entropy Be Normalized?

### Recommendation: `H / log2(V)` where V = number of unique n-grams observed

This is called **normalized entropy**, **efficiency**, or **evenness** in the information theory literature (Shannon 1948, Cover & Thomas 2006). It measures how uniformly the observed n-grams are distributed.

- **Range**: Always [0, 1]. Value of 0 means one n-gram completely dominates; value of 1 means all n-grams occur equally often (maximum diversity).
- **Denominator**: `log2(V)` is the maximum possible entropy for a distribution over V distinct outcomes (achieved when the distribution is uniform).
- **Standard usage**: This is the canonical normalization in information theory, ecology (species evenness), and NLP lexical diversity measurement.

### Why Not the Alternatives?

| Approach | Formula | Problem |
|----------|---------|---------|
| Raw bits (MIMIC) | H = -sum(p log2 p) | Not bounded; different scales per n-gram level; cannot combine into composite |
| H / log2(N) where N = number of texts | H / log2(4) = H / 2 | Produces values >> 1 for our use case (typical H ~ 7 bits / 2 = 3.5). Only valid when computing entropy *over which text a word came from*, not over n-gram frequency distributions |
| H / log2(V_theoretical) where V = V^n | E.g., for trigrams with V=600 base vocab, V^3 = 216M | All scores collapse near 0 because the theoretical n-gram space is astronomically larger than observed n-grams |

### What MIMIC Does

MIMIC (Chen et al., ASE 2025 RT, section 4.3) reports **raw Shannon Entropy in bits** without normalization. Their Figure 7 shows values ranging 1-5 bits across n-gram levels (n=1,2,3) for Minecraft action sequences. They use raw entropy values for paired t-tests comparing diversity between personality-driven and baseline agents.

This works for MIMIC's purpose (statistical comparison of two conditions on the same task) but is **unsuitable for a composite 0-1 score** because:
- Unigram entropy ranges ~5-9 bits for our plan texts
- Bigram entropy ranges ~7-11 bits
- Trigram entropy ranges ~8-11 bits
- Averaging raw bits implicitly weights higher-n more heavily

### What the NLP Diversity Literature Does

The survey by Amitness (2026, "Evals for Diversity in Synthetic Data") documents the standard approach:

> "Divide [the entropy] by the entropy of the ideal uniform distribution over the n-grams to get a normalized diversity score between 0 and 1."

This is mathematically equivalent to `H / log2(V)` since the uniform distribution entropy over V items equals `log2(V)`.

## 2. Practical Entropy Ranges for 4 Plan Variants

For 4 plan variants of ~500 significant words each (~2000 words pooled):

| N-gram level | Unique n-grams (typical) | H_max = log2(V) | Raw H range | Normalized range |
|-------------|--------------------------|------------------|-------------|-----------------|
| n=1 (unigrams) | 300-700 | 8.2-9.4 bits | 5-8 bits | 0.60-0.90 |
| n=2 (bigrams) | 800-3000 | 9.6-11.5 bits | 7-10 bits | 0.65-0.92 |
| n=3 (trigrams) | 1200-1900 | 10.2-10.9 bits | 8-10.5 bits | 0.75-0.97 |

**Key observations**:
- Higher n-gram levels tend toward higher normalized values because trigrams are naturally more unique (most appear only once, giving near-uniform distribution).
- The diversity signal is strongest at the unigram level (wider normalized range) and weakest at the trigram level (compressed range near 1.0).
- For *diverse* plans (different lenses), expect normalized entropy ~0.80-0.90 across levels.
- For *homogeneous* plans (same lens), expect ~0.65-0.80 across levels.

## 3. Aggregating Across N-gram Levels

Two strategies from the literature:

### A) Product (Li et al. 2022)

```
ent_composite = Ent_norm(1) * Ent_norm(2) * Ent_norm(3)
```

- Strict: if any single n-gram level scores low, the product collapses.
- Used in dialogue diversity evaluation.
- Too harsh for a thermostat warning system.

### B) Mean (preferred)

```
ent_composite = (Ent_norm(1) + Ent_norm(2) + Ent_norm(3)) / 3
```

- Robust: no single n-gram level dominates.
- Standard default in evaluation frameworks.
- **Recommended for our use case.**

## 4. Combining Jaccard Distance and Normalized Entropy

### Recommendation: Simple average (equal weight)

```
composite = (jaccard_distance + mean_normalized_entropy) / 2
```

### Why This Is Sound

1. **Both metrics are on [0, 1]**: Jaccard distance is naturally [0, 1]; normalized entropy is [0, 1] after normalization.

2. **They capture complementary aspects**:
   - **Jaccard distance**: Measures *vocabulary set overlap* between pairs of plans. High distance means plans use different words. This is a **set-level** signal.
   - **Normalized entropy**: Measures *distributional evenness* of n-gram usage across the pooled corpus. High entropy means no n-gram dominates. This is a **frequency-level** signal.

3. **Precedent**: The JaccDiv paper (2025) uses Jaccard as a standalone diversity metric. The NLP diversity evaluation survey (amitness.com) documents that multiple diversity metrics "capture different facets" and are "weakly correlated," recommending using them together. Combining complementary metrics via simple average is standard practice when no principled weighting exists.

4. **Equal weighting is the simplest defensible choice**:
   - Avoids introducing a tuning hyperparameter.
   - Can always be refined later with empirical data from the eval suite.
   - The Vendi Score (Friedman & Dieng, 2022) shows that the "right" diversity definition depends on the similarity function chosen — there is no universal optimal weighting.

### Alternative: Weighted average (future refinement)

If empirical evaluation shows one metric is more discriminative:
```
composite = alpha * jaccard_distance + (1 - alpha) * mean_normalized_entropy
```

The weight `alpha` could be tuned by measuring correlation with human diversity judgments on the evaluation corpus. Not recommended for v1.

## 5. Threshold for Low-Diversity Warning

### Recommendation: Default threshold = 0.30

### Reasoning

There is **no empirical consensus** in the literature for a universal diversity threshold. The threshold must be domain-specific. Here is the reasoning for 0.30:

1. **Empirical anchor from our eval data**: In the metamorphic diversity test (`test/eval/diversity.test.ts`), the minimum similarity delta between homogeneous and diverse plans is 0.01 (Jaccard similarity). Diverse lenses typically produce Jaccard distance ~0.55-0.70 and normalized entropy ~0.75-0.85, giving composite ~0.65-0.78. Homogeneous lenses produce ~0.40-0.55 and ~0.65-0.75, giving composite ~0.52-0.65.

2. **The warning should fire for pathological cases**, not borderline ones:
   - Nearly-identical plans: composite ~0.15-0.30 (very low Jaccard distance + low entropy)
   - Low diversity: composite ~0.30-0.50
   - Moderate diversity: composite ~0.50-0.65
   - Good diversity: composite ~0.65-0.80
   - Exceptional diversity: composite ~0.80+

3. **A threshold of 0.30 catches the case where lenses have essentially no effect** — the plans are near-duplicates. This avoids false positives on reasonable runs while catching genuine failures.

4. **Configurable**: The threshold should be a config field with 0.30 as default, allowing users to tighten or loosen it based on their task.

## 6. Implementation Changes Required

### Current state (`test/eval/helpers/metrics.ts`)

`computeShannonEntropy()` returns raw bits. The `mean` field averages raw bits across n-gram sizes, which is mathematically unsound for a composite (implicitly weights higher n-gram levels more).

### Proposed changes

1. **Add normalized entropy to `EntropyResult`**:
   ```typescript
   interface EntropyResult {
     readonly perNgram: Record<number, number>;          // raw bits (keep for MIMIC compatibility)
     readonly perNgramNormalized: Record<number, number>; // H / log2(V) per n-gram level
     readonly mean: number;                               // mean of raw bits (keep for backward compat)
     readonly normalizedMean: number;                     // mean of normalized values (new)
   }
   ```

2. **Compute normalization in the entropy loop**:
   ```typescript
   // After computing entropy for each n-gram size:
   const uniqueCount = freq.size;  // V = number of unique n-grams observed
   const hMax = uniqueCount > 1 ? Math.log2(uniqueCount) : 0;
   perNgramNormalized[n] = hMax > 0 ? entropy / hMax : 0;
   ```

3. **Add composite score function**:
   ```typescript
   function computeDiversityComposite(
     jaccardDistance: number,
     normalizedEntropyMean: number,
   ): number {
     return (jaccardDistance + normalizedEntropyMean) / 2;
   }
   ```

## 7. Summary of Recommendations

| Question | Recommendation | Confidence |
|----------|---------------|------------|
| Normalization formula | `H / log2(V)` where V = unique n-grams observed | High (standard in information theory) |
| Aggregation across n-gram levels | Mean of normalized values | High (robust, standard default) |
| Composite of Jaccard + entropy | Simple average, equal weight | Medium-High (defensible, improvable later) |
| Default threshold | 0.30 | Medium (empirical calibration needed) |
| Keep raw bits in output | Yes, for MIMIC-compatible statistical tests | High |

## Sources

- MIMIC (Chen et al., ASE 2025 RT) section 4.3 — raw Shannon Entropy on n-gram frequencies
- Song et al. (ASE NIER 2025) — structural entropy normalization via ratio H(Q)/H(P,Q)
- Li et al. (2022) — product aggregation of normalized n-gram diversity scores
- Amitness (2026), "Evals for Diversity in Synthetic Data" — normalized entropy formula, survey of aggregation strategies
- JaccDiv (2025) — Jaccard-based text diversity metric
- Vendi Score (Friedman & Dieng, 2022) — Shannon entropy of similarity matrix eigenvalues
- Hashimoto et al. (2019), "Jointly Measuring Diversity and Quality" — MS-Jaccard, temperature-diversity tradeoff
- Shannon (1948), Cover & Thomas (2006) — normalized entropy / efficiency definition
