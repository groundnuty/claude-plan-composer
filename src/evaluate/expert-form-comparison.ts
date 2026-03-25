/**
 * Expert-form comparison: human vs LLM agreement metrics.
 *
 * Computes item-level agreement, overall percentage, and Cohen's kappa
 * for inter-rater reliability across 3 categories (D/P/M).
 */

import type {
  ExpertFormOutput,
  Verdict,
  PreferenceAnswer,
} from "./expert-form-evaluator.js";

// ── Types ────────────────────────────────────────────────────────────────

export interface ItemAgreement {
  readonly item: string;
  readonly plan: string;
  readonly human: string;
  readonly llm: string;
  readonly agrees: boolean;
}

export interface PreferenceAgreement {
  readonly question: string;
  readonly human: string;
  readonly llm: string;
  readonly agrees: boolean;
}

export interface HumanVsLLMComparison {
  readonly itemAgreement: readonly ItemAgreement[];
  readonly overallAgreement: number;
  readonly cohensKappa: number;
  readonly preferenceAgreement: readonly PreferenceAgreement[];
}

// ── Cohen's kappa ────────────────────────────────────────────────────────

const CATEGORIES: readonly Verdict[] = ["Discovered", "Partial", "Missed"];

/**
 * Compute Cohen's kappa for inter-rater reliability across 3 categories.
 *
 * kappa = (po - pe) / (1 - pe)
 *
 * where po = observed agreement, pe = expected agreement by chance.
 * Returns 0.0 when pe === 1.0 (both raters assign everything to one category).
 */
export function computeCohensKappa(
  humanVerdicts: readonly string[],
  llmVerdicts: readonly string[],
): number {
  if (humanVerdicts.length === 0 || humanVerdicts.length !== llmVerdicts.length) {
    return 0;
  }

  const n = humanVerdicts.length;

  // Observed agreement
  let agreeCount = 0;
  for (let i = 0; i < n; i++) {
    if (humanVerdicts[i] === llmVerdicts[i]) {
      agreeCount++;
    }
  }
  const po = agreeCount / n;

  // Expected agreement by chance
  let pe = 0;
  for (const cat of CATEGORIES) {
    const humanProp = humanVerdicts.filter((v) => v === cat).length / n;
    const llmProp = llmVerdicts.filter((v) => v === cat).length / n;
    pe += humanProp * llmProp;
  }

  if (pe >= 1.0) {
    return 0;
  }

  return (po - pe) / (1 - pe);
}

// ── Comparison ───────────────────────────────────────────────────────────

/**
 * Compare LLM evaluation results with human expert answers.
 *
 * Computes item-level agreement for each (item, plan) pair,
 * overall agreement percentage, Cohen's kappa, and preference agreement.
 */
export function compareWithHuman(
  llmResults: ExpertFormOutput,
  humanAnswers: ExpertFormOutput,
): HumanVsLLMComparison {
  const itemAgreement: ItemAgreement[] = [];
  const humanFlatVerdicts: string[] = [];
  const llmFlatVerdicts: string[] = [];

  // Match checklist items by item text
  for (const llmVerdict of llmResults.groundTruth) {
    const humanVerdict = humanAnswers.groundTruth.find(
      (h) => h.item === llmVerdict.item,
    );
    if (!humanVerdict) continue;

    // Compare verdicts for each plan
    const planLabels = Object.keys(llmVerdict.verdicts);
    for (const plan of planLabels) {
      const llmV = llmVerdict.verdicts[plan];
      const humanV = humanVerdict.verdicts[plan];
      if (llmV === undefined || humanV === undefined) continue;

      const agrees = llmV === humanV;
      itemAgreement.push({
        item: llmVerdict.item,
        plan,
        human: humanV,
        llm: llmV,
        agrees,
      });

      humanFlatVerdicts.push(humanV);
      llmFlatVerdicts.push(llmV);
    }
  }

  const overallAgreement =
    itemAgreement.length > 0
      ? itemAgreement.filter((a) => a.agrees).length / itemAgreement.length
      : 0;

  const cohensKappa = computeCohensKappa(humanFlatVerdicts, llmFlatVerdicts);

  // Preference agreement
  const preferenceAgreement: PreferenceAgreement[] = [];
  for (const llmPref of llmResults.targetedQuestions) {
    const humanPref = humanAnswers.targetedQuestions.find(
      (h: PreferenceAnswer) => h.question === llmPref.question,
    );
    if (!humanPref) continue;

    preferenceAgreement.push({
      question: llmPref.question,
      human: humanPref.preference,
      llm: llmPref.preference,
      agrees: llmPref.preference === humanPref.preference,
    });
  }

  return {
    itemAgreement,
    overallAgreement,
    cohensKappa,
    preferenceAgreement,
  };
}
