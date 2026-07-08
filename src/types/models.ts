/**
 * Centralized Claude model identifiers.
 *
 * Single source of truth for model strings used as defaults in config
 * schemas (generate/merge) and across the evaluate/verify phases.
 *
 * Naming convention:
 *   - {OPUS,SONNET,HAIKU}_DEFAULT — bare model id (e.g. "claude-opus-4-8")
 *   - OPUS_1M                    — variant tagged with the 1M-context suffix
 *
 * The Agent SDK accepts the bare id and `[1m]`-suffixed variant for models
 * that support 1M context. Generate/merge use the 1M variant because the
 * pipeline routinely embeds 50-100k tokens of source plans; eval/verify use
 * the bare variant because their prompts fit comfortably in 200K.
 *
 * FABLE_5 is exported as an available id (Anthropic's most capable widely
 * released model) but is intentionally wired to NO default — verify it on
 * your own Console (real id, pricing, standard safety clearance) before
 * pointing a phase default at it. The "Mythos" / safeguards-lifted variant is
 * deliberately never referenced here.
 */

export const OPUS_DEFAULT = "claude-opus-4-8";
export const OPUS_1M = "claude-opus-4-8[1m]";
export const SONNET_DEFAULT = "claude-sonnet-5";
export const HAIKU_DEFAULT = "claude-haiku-4-5-20251001";
/** Available, but not a default — see the note above. */
export const FABLE_5 = "claude-fable-5";

/** Grouped aliases for callers that prefer a namespace. */
export const MODELS = {
  OPUS: OPUS_DEFAULT,
  OPUS_1M,
  SONNET: SONNET_DEFAULT,
  HAIKU: HAIKU_DEFAULT,
  FABLE: FABLE_5,
} as const;

export type ClaudeModelId =
  | typeof OPUS_DEFAULT
  | typeof OPUS_1M
  | typeof SONNET_DEFAULT
  | typeof HAIKU_DEFAULT
  | typeof FABLE_5;
