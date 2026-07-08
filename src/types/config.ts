import { z } from "zod";
import { OPUS_1M } from "./models.js";

/**
 * Reasoning effort level passed to the SDK as `Options.effort`. Higher
 * effort means deeper thinking and longer wall-clock; lower means
 * faster responses. Mirrors the SDK's exported `EffortLevel` type
 * (added in SDK 0.2.84).
 *
 *   - low    — minimal thinking, fastest responses
 *   - medium — moderate thinking (SDK default)
 *   - high   — deep reasoning
 *   - xhigh  — deeper than high (Opus 4.7+ only)
 *   - max    — maximum effort (Opus 4.6/4.7/4.8, Sonnet 4.6)
 */
export const EffortLevelSchema = z.enum([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type EffortLevel = z.infer<typeof EffortLevelSchema>;

export const VariantSchema = z
  .object({
    name: z.string(),
    guidance: z.string().default(""),
    model: z.string().optional(),
    promptFile: z.string().optional(),
  })
  .strict();

/**
 * Common per-server fields shared by all transports. The `alwaysLoad` flag
 * matters under SDK 0.3.142+: MCP servers connect in the background by
 * default, so sessions start before slow servers report `status: pending`
 * in `init`. Setting `alwaysLoad: true` makes the SDK wait for the server
 * before turn 1 (capped at 5s), restoring the synchronous 0.2.x behaviour
 * that user-configured MCP servers are ready when query() returns. cpc
 * defaults this to true because a user who took the trouble to configure
 * a server typically wants it available; opt out per-server when async
 * semantics are intentional.
 */
const McpAlwaysLoadField = z.boolean().default(true);

/** MCP stdio server config (command + args) */
export const McpStdioServerSchema = z.object({
  type: z.literal("stdio").optional(),
  command: z.string(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  alwaysLoad: McpAlwaysLoadField,
});

/** MCP SSE server config (URL-based) */
export const McpSseServerSchema = z.object({
  type: z.literal("sse"),
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
  alwaysLoad: McpAlwaysLoadField,
});

/** MCP HTTP server config (URL-based) */
export const McpHttpServerSchema = z.object({
  type: z.literal("http"),
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
  alwaysLoad: McpAlwaysLoadField,
});

export const McpServerSchema = z.union([
  McpStdioServerSchema,
  McpSseServerSchema,
  McpHttpServerSchema,
]);

export const GenerateConfigSchema = z
  .object({
    model: z.string().default(OPUS_1M),
    /**
     * Fallback model tried when the primary is overloaded/unavailable
     * (SDK Options.fallbackModel, Claude Code 2.1.166+). Undefined = no
     * fallback. Useful for long parallel fan-outs where an overload on one
     * variant shouldn't fail the whole run.
     */
    fallbackModel: z.string().optional(),
    maxTurns: z.number().default(80),
    timeoutMs: z.number().default(3_600_000),
    budgetUsd: z.number().optional(),
    workDir: z.string().default(""),
    prompt: z.string().optional(),
    context: z.string().optional(),
    additionalDirs: z.array(z.string()).default([]),
    mcpConfig: z.string().optional(),
    mcpServers: z.record(z.string(), McpServerSchema).default({}),
    strictMcp: z.boolean().default(true),
    tools: z
      .array(z.string())
      .default(["Read", "Glob", "Bash", "Write", "WebFetch", "WebSearch"]),
    settingSources: z.array(z.enum(["user", "project", "local"])).default([]),
    sessionSettings: z.record(z.string(), z.unknown()).default({}),
    systemPrompt: z.string().optional(),
    variants: z.array(VariantSchema).default([
      { name: "security", guidance: "" },
      { name: "maintainability", guidance: "" },
      { name: "performance", guidance: "" },
      { name: "critical-review", guidance: "" },
    ]),
    autoLenses: z.boolean().default(false),
    sequentialDiversity: z.boolean().default(false),
    /**
     * Generate the lens plans one at a time (token pacing) instead of the
     * default parallel fan-out, with a confirmation gate after each plan.
     * Use on a heavy model when a big parallel burst would blow the token
     * budget. Unlike `sequentialDiversity`, this does NOT let lenses see each
     * other — each lens session is still fully independent, so plan quality
     * and the multi-lens methodology are unchanged; only the schedule differs.
     * Compatible with per-variant promptFile. Assumes an interactive terminal
     * for the gate. Pair with `--resume` to continue a stopped/interrupted run.
     */
    sequential: z.boolean().default(false),
    staggerMs: z.number().default(0),
    lensModel: z.string().default("haiku"),
    lensCount: z.number().default(4),
    lensTimeoutMs: z.number().default(120_000),
    minOutputBytes: z.number().default(5000),
    diversityThreshold: z.number().min(0).max(1).default(0.3),
    selfReflection: z.boolean().default(false),
    blocklist: z
      .array(
        z.object({
          pattern: z.string(),
          reason: z.string().default(""),
        }),
      )
      .default([]),
    /**
     * Reasoning effort for generation sessions (SDK Options.effort).
     * Higher values use deeper thinking; lower values respond faster.
     * Default 'medium' matches the SDK's own default. Variants generally
     * benefit from `high` for plan quality.
     */
    effort: EffortLevelSchema.default("medium"),
    /**
     * API-side task budget in tokens (SDK Options.taskBudget.total). When
     * set, the model paces tool use within the budget and tries to wrap
     * up cleanly before hitting the limit. Distinct from `maxTurns`
     * (hard cap on round-trips) and `budgetUsd` (hard cap on cost).
     *
     * Undefined disables the feature (default). Set to e.g. 200_000 for
     * generation sessions that should aim to finish within ~$0.03 of
     * Sonnet output.
     */
    taskBudgetTokens: z.number().optional(),
    /**
     * Pre-warm the CLI subprocess before fanning out parallel variant
     * sessions (SDK startup(), 0.2.89+). The OS page cache is primed so
     * the first variant's spawn doesn't pay the cold-start tax. Cheap
     * (~50ms, no API call) but not free, so off by default. Enable when
     * wall-clock matters more than process count.
     */
    prewarm: z.boolean().default(false),
  })
  .strict();

export type GenerateConfig = z.infer<typeof GenerateConfigSchema>;

export const MergeStrategySchema = z.enum([
  "simple",
  "agent-teams",
  "subagent-debate",
  "preserve",
]);

export const DimensionSchema = z.union([
  z.string(),
  z.object({ name: z.string(), weight: z.number() }),
]);

export const MergeConfigSchema = z
  .object({
    model: z.string().default(OPUS_1M),
    /** Fallback model when the primary is overloaded (SDK Options.fallbackModel). */
    fallbackModel: z.string().optional(),
    maxTurns: z.number().default(120),
    timeoutMs: z.number().default(3_600_000),
    budgetUsd: z.number().optional(),
    workDir: z.string().default(""),
    mcpConfig: z.string().optional(),
    mcpServers: z.record(z.string(), McpServerSchema).default({}),
    strictMcp: z.boolean().default(true),
    settingSources: z.array(z.enum(["user", "project", "local"])).default([]),
    strategy: MergeStrategySchema.default("simple"),
    comparisonMethod: z.enum(["holistic", "pairwise"]).default("holistic"),
    projectDescription: z.string().default(""),
    role: z.string().default("an expert analyst"),
    systemPrompt: z.string().optional(),
    dimensions: z
      .array(DimensionSchema)
      .default([
        "Approach and strategy",
        "Scope and priorities",
        "Technical depth and specificity",
        "Architecture and structure",
        "Risk assessment and trade-offs",
        "Actionability and next steps",
      ]),
    constitution: z
      .array(z.string())
      .default([
        "Every recommendation must include rationale — no unexplained choices",
        "Every trade-off must be explicitly acknowledged with pros and cons",
        "No section should be purely aspirational — each needs a concrete next step",
        "Risks identified in any source plan must appear in the merged plan",
        "The plan must be self-consistent — no section contradicts another",
        "Resolve conflicts between lens perspectives explicitly — do not silently drop one side",
        "The merged plan must be executable by an autonomous agent — no ambiguity, no vague instructions",
        "Include acceptance criteria for each major decision",
      ]),
    advocateInstructions: z
      .string()
      .default(
        "Champion your plan's unique contributions. " +
          "Identify at least 4 weaknesses in your OWN plan and " +
          "at least 4 strengths in competing plans. " +
          "Be specific — cite exact sections, data points, and recommendations. " +
          "The more honest your self-critique, the better the merged plan will be.",
      ),
    outputGoal: z
      .string()
      .default(
        "The merged plan must be standalone — readable without the source plans.",
      ),
    outputTitle: z.string().default("Merged Plan"),
    mergeStages: z.union([z.literal(1), z.literal(2)]).default(1),
    typedResolution: z.boolean().default(true),
    holistic: z.boolean().default(false),
    refinement: z.boolean().default(true),
    evalScoring: z.enum(["binary", "likert"]).default("binary"),
    evalPasses: z.number().default(1),
    evalConsensus: z.enum(["median", "majority", "min"]).default("median"),
    debateRounds: z.number().min(1).max(10).optional(),
    peerDebate: z.boolean().default(true),
    /**
     * Reasoning effort for the merge session (SDK Options.effort).
     * Merge benefits from deep reasoning — default 'high'.
     */
    effort: EffortLevelSchema.default("high"),
    /**
     * Reasoning effort for the evaluate phase (judge sessions).
     * Cheap judges work fine with `low`; bump to `medium` for
     * higher-stakes evaluations.
     */
    evalEffort: EffortLevelSchema.default("low"),
    /**
     * Reasoning effort for the verify phase quality gates and
     * pre-mortem. Verification is quality-critical — default 'high'.
     */
    verifyEffort: EffortLevelSchema.default("high"),
    /**
     * API-side task budget in tokens for the merge session. See the
     * matching field on GenerateConfigSchema for semantics.
     */
    taskBudgetTokens: z.number().optional(),
  })
  .strict();

export type MergeConfig = z.infer<typeof MergeConfigSchema>;
