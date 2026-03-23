/**
 * Deliberation density — counts comparison, trade-off, and
 * alternative-consideration language per 1000 words.
 * Pure regex, zero LLM cost, zero bias.
 */

const DELIBERATION_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  // Explicit comparisons
  { name: "compared_to", pattern: /\bcompared to\b/gi },
  { name: "versus", pattern: /\b(?:versus|vs\.?)\b/gi },
  { name: "unlike", pattern: /\bunlike\b/gi },
  { name: "whereas", pattern: /\bwhereas\b/gi },
  { name: "in_contrast", pattern: /\bin contrast\b/gi },

  // Alternative consideration
  { name: "alternative", pattern: /\balternative(?:ly|s)?\b/gi },
  { name: "option", pattern: /\boption(?:s|al)?\b/gi },
  { name: "instead_of", pattern: /\binstead of\b/gi },
  { name: "rather_than", pattern: /\brather than\b/gi },
  { name: "rejected", pattern: /\brejecte?d?\b/gi },

  // Trade-off language
  { name: "trade_off", pattern: /\btrade-?off\b/gi },
  { name: "at_the_cost_of", pattern: /\bat the (?:cost|expense) of\b/gi },
  { name: "however", pattern: /\bhowever\b/gi },
  { name: "on_the_other_hand", pattern: /\bon the other hand\b/gi },

  // Decision language
  { name: "recommend", pattern: /\b(?:we )?recommend\b/gi },
  { name: "prefer", pattern: /\bprefer(?:red|able|ably)?\b/gi },
  { name: "chose_over", pattern: /\bchose\b[^.]*\bover\b/gi },
  { name: "selected", pattern: /\bselected?\b/gi },
  { name: "pros_cons", pattern: /\b(?:pros?\s+(?:and\s+)?cons?|advantages?\s+(?:and\s+)?disadvantages?)\b/gi },
  { name: "weigh", pattern: /\bweigh(?:ing|ed|s)?\b/gi },
];

export interface DeliberationResult {
  readonly totalMarkers: number;
  readonly wordCount: number;
  readonly densityPer1000: number;
  readonly byPattern: Readonly<Record<string, number>>;
}

export function measureDeliberation(text: string): DeliberationResult {
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  const byPattern: Record<string, number> = {};
  let totalMarkers = 0;

  for (const { name, pattern } of DELIBERATION_PATTERNS) {
    pattern.lastIndex = 0;
    const matches = text.match(pattern);
    const count = matches?.length ?? 0;
    byPattern[name] = count;
    totalMarkers += count;
  }

  return {
    totalMarkers,
    wordCount,
    densityPer1000: wordCount > 0 ? (totalMarkers / wordCount) * 1000 : 0,
    byPattern,
  };
}
