import type { PlanSet } from "../types/plan.js";

/** A single blocklist violation found in a generated plan. */
export interface BlocklistViolation {
  readonly plan: string;
  readonly pattern: string;
  readonly count: number;
  readonly reason: string;
}

/** Scan all plans for blocklist pattern matches (case-insensitive).
 *  Returns an empty array when the blocklist is empty or no violations found. */
export function validateBlocklist(
  plans: PlanSet,
  blocklist: readonly { readonly pattern: string; readonly reason: string }[],
): readonly BlocklistViolation[] {
  if (blocklist.length === 0) return [];
  const violations: BlocklistViolation[] = [];
  for (const plan of plans.plans) {
    for (const entry of blocklist) {
      const regex = new RegExp(entry.pattern, "gi");
      const matches = plan.content.match(regex);
      if (matches) {
        violations.push({
          plan: plan.variant.name,
          pattern: entry.pattern,
          count: matches.length,
          reason: entry.reason,
        });
      }
    }
  }
  return violations;
}
