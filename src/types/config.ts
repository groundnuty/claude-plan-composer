import { z } from "zod";
import { OPUS_1M } from "./models.js";

export const VariantSchema = z
  .object({
    name: z.string(),
    guidance: z.string().default(""),
    model: z.string().optional(),
    promptFile: z.string().optional(),
  })
  .strict();

/** MCP stdio server config (command + args) */
export const McpStdioServerSchema = z.object({
  type: z.literal("stdio").optional(),
  command: z.string(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
});

/** MCP SSE server config (URL-based) */
export const McpSseServerSchema = z.object({
  type: z.literal("sse"),
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
});

/** MCP HTTP server config (URL-based) */
export const McpHttpServerSchema = z.object({
  type: z.literal("http"),
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
});

export const McpServerSchema = z.union([
  McpStdioServerSchema,
  McpSseServerSchema,
  McpHttpServerSchema,
]);

export const GenerateConfigSchema = z
  .object({
    model: z.string().default(OPUS_1M),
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
  })
  .strict();

export type GenerateConfig = z.infer<typeof GenerateConfigSchema>;

export const MergeStrategySchema = z.enum([
  "simple",
  "agent-teams",
  "subagent-debate",
]);

export const DimensionSchema = z.union([
  z.string(),
  z.object({ name: z.string(), weight: z.number() }),
]);

export const MergeConfigSchema = z
  .object({
    model: z.string().default(OPUS_1M),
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
  })
  .strict();

export type MergeConfig = z.infer<typeof MergeConfigSchema>;
