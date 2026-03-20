/**
 * Provenance marker measurement — counts decision justification patterns.
 * Pure regex, zero LLM cost, zero bias.
 */

const PROVENANCE_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  { name: "because", pattern: /\bbecause\b/gi },
  { name: "since", pattern: /\bsince\b/gi },
  { name: "due_to", pattern: /\bdue to\b/gi },
  { name: "this_ensures", pattern: /\bthis ensures\b/gi },
  { name: "the_reason", pattern: /\bthe reason\b/gi },
  { name: "motivated_by", pattern: /\bmotivated by\b/gi },
  { name: "justified_by", pattern: /\bjustified by\b/gi },
  { name: "we_chose", pattern: /\bwe chose\b/gi },
  { name: "compared_to", pattern: /\bcompared to\b/gi },
  { name: "trade_off", pattern: /\btrade-?off\b/gi },
  { name: "alternative", pattern: /\balternative(?:ly|s)?\b/gi },
  { name: "rationale", pattern: /\brationale\b/gi },
  { name: "in_order_to", pattern: /\bin order to\b/gi },
  { name: "rather_than", pattern: /\brather than\b/gi },
  { name: "instead_of", pattern: /\binstead of\b/gi },
];

export interface ProvenanceResult {
  readonly totalMarkers: number;
  readonly wordCount: number;
  readonly densityPer1000: number;
  readonly byPattern: Readonly<Record<string, number>>;
}

export function measureProvenance(text: string): ProvenanceResult {
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  const byPattern: Record<string, number> = {};
  let totalMarkers = 0;

  for (const { name, pattern } of PROVENANCE_PATTERNS) {
    // Reset lastIndex for global regex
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
