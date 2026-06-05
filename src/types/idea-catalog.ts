import { z } from "zod";

/**
 * The output of the `preserve` merge strategy.
 *
 * Unlike the other merge strategies, preserve does NOT collapse the N variant
 * plans into a single consensus plan. It catalogs the DISTINCT ideas raised
 * across all variants, keeping genuinely divergent (even contradictory)
 * directions side by side so a downstream agent can pick one and follow it.
 *
 * This is the "brainstorm-then-preserve" counterpart to the usual
 * "brainstorm-then-converge" merge.
 */

/**
 * Tolerate the LLM emitting `null` for an optional array (a very common
 * empty-representation) instead of omitting the key or sending `[]`. Without
 * this, an explicit `null` would fail validation and discard the whole catalog,
 * because Zod's `.default()` only fills in for `undefined`, not `null`.
 */
const optionalStringArray = z
  .array(z.string().min(1))
  .nullish()
  .transform((v) => v ?? [])
  .readonly();

const optionalIdArray = z
  .array(z.number().int().positive())
  .nullish()
  .transform((v) => v ?? [])
  .readonly();

/** A single distinct idea / direction extracted from the variant plans. */
export const CatalogIdeaSchema = z.object({
  id: z.number().int().positive(),
  /** Short, distinctive title for the idea. */
  title: z.string().min(1),
  /** The idea / direction itself, in enough detail to act on. */
  idea: z.string().min(1),
  /**
   * Which variant lenses raised this idea. More than one name means the
   * lenses converged on it independently — a signal of robustness.
   */
  sourceLenses: z.array(z.string().min(1)).min(1).readonly(),
  /** The key assumption the idea bets on — what must be true for it to work. */
  bet: z.string().min(1),
  /**
   * How a downstream autonomous agent could test or validate the idea —
   * the cheapest experiment, signal, or check that would confirm or kill it.
   */
  validation: z.string().min(1),
  /** Notable risks or failure modes. */
  risks: optionalStringArray,
  /** Ids of related ideas (complements, or mutually-exclusive alternatives). */
  relatedIdeaIds: optionalIdArray,
});

export type CatalogIdea = z.infer<typeof CatalogIdeaSchema>;

/** A theme multiple lenses converged on, surfaced for the reader. */
export const ConvergentThemeSchema = z.object({
  theme: z.string().min(1),
  lenses: z.array(z.string().min(1)).min(1).readonly(),
});

export type ConvergentTheme = z.infer<typeof ConvergentThemeSchema>;

/** The full preserved idea catalog. */
export const IdeaCatalogSchema = z.object({
  /** Distinct ideas, de-duplicated across variants but NOT merged. */
  ideas: z.array(CatalogIdeaSchema).readonly(),
  /** Themes that more than one lens independently raised. */
  convergentThemes: z
    .array(ConvergentThemeSchema)
    .nullish()
    .transform((v) => v ?? [])
    .readonly(),
  /** Brief orientation for the reader — NOT a recommendation of one idea. */
  summary: z.string().min(1),
});

export type IdeaCatalog = z.infer<typeof IdeaCatalogSchema>;
