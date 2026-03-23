/**
 * Configuration for CheckEval v2 — specificity-focused checklists.
 *
 * Items demand EXACT values, parameters, and artifacts — not topic mentions.
 * Each question embeds what a YES requires so judges have no room for interpretation.
 */

// ── Task definitions ─────────────────────────────────────────────────────

export interface TaskDef {
  readonly name: "star" | "deepfri" | "daytrader";
  readonly promptPath: string;
  readonly plans: readonly PlanDef[];
}

export interface PlanDef {
  readonly id: string;
  readonly path: string;
}

export const TASKS: readonly TaskDef[] = [
  {
    name: "star",
    promptPath: "eval/experiments/star-pipeline-opus-v3/prompt.md",
    plans: [
      { id: "star-c0", path: "eval/experiments/star-pipeline-opus-v3/c0/plan-baseline.md" },
      { id: "star-c3-simple", path: "eval/experiments/star-pipeline-opus-v3/c3/merged-plan.md" },
      { id: "star-c3-teams", path: "eval/experiments/star-pipeline-opus-v3/c3-teams/merged-plan.md" },
    ],
  },
  {
    name: "deepfri",
    promptPath: "eval/experiments/deepfri-opus-v5/prompt.md",
    plans: [
      { id: "deepfri-c0", path: "eval/experiments/deepfri-opus-v5/results/c0/plan-baseline.md" },
      { id: "deepfri-c3-simple", path: "eval/experiments/deepfri-opus-v5/results/c3/merged-plan.md" },
      { id: "deepfri-c3-teams", path: "eval/experiments/deepfri-opus-v5/results/c3-teams/merged-plan.md" },
    ],
  },
  {
    name: "daytrader",
    promptPath: "eval/experiments/daytrader-opus-v2/prompt.md",
    plans: [
      { id: "daytrader-c0", path: "eval/experiments/daytrader-opus-v2/c0/plan-baseline.md" },
      { id: "daytrader-c3-simple", path: "eval/experiments/daytrader-opus-v2/c3/merged-plan.md" },
      { id: "daytrader-c3-teams", path: "eval/experiments/daytrader-opus-v2/c3-teams/merged-plan.md" },
    ],
  },
] as const;

// ── Judge definitions ────────────────────────────────────────────────────

export interface JudgeDef {
  readonly name: string;
  readonly modelId: string;
  readonly family: "claude" | "openai" | "gemini";
  readonly fileName: string;
  readonly fallback?: string;
}

export const JUDGES: readonly JudgeDef[] = [
  { name: "Claude Sonnet 4.6", modelId: "claude-sonnet-4-6", family: "claude", fileName: "sonnet-4-6" },
  { name: "Claude Opus", modelId: "claude-opus-4-6", family: "claude", fileName: "opus" },
  { name: "Gemini 2.5 Pro", modelId: "gemini-2.5-pro", family: "gemini", fileName: "gemini" },
  { name: "GPT-4o", modelId: "gpt-4o", family: "openai", fileName: "gpt4o" },
  { name: "o3", modelId: "o3", family: "openai", fileName: "o3", fallback: "o3-mini" },
] as const;

// ── Categories ───────────────────────────────────────────────────────────

export const SPECIFICITY_CATEGORIES = [
  "architecture-decisions",
  "data-management",
  "error-handling",
  "cost-and-resources",
  "implementation-sequencing",
  "testing-and-validation",
  "operational-concerns",
  "domain-specific",
] as const;

// ── Prompt templates ─────────────────────────────────────────────────────

export function buildGenerationPrompt(
  taskName: string,
  taskDescription: string,
): string {
  return `You are designing an evaluation checklist for software engineering plans.
Generate YES/NO questions that test whether a plan provides IMPLEMENTABLE
DETAIL — not whether it mentions a topic.

CRITICAL RULES:
- Each question must specify WHAT EXACT INFORMATION must be present for a YES
- The question itself must list the specific values, parameters, or artifacts required
- A plan that merely mentions the topic without concrete details MUST score NO
- A plan that provides the exact information specified MUST score YES
- There should be no room for judge interpretation

Categories (generate 3-6 per category):
1. architecture-decisions
2. data-management
3. error-handling
4. cost-and-resources
5. implementation-sequencing
6. testing-and-validation
7. operational-concerns
8. domain-specific

EXAMPLES OF BAD ITEMS (too easy — any mention scores YES):
- "Does the plan address error handling?" → BAD
- "Does the plan consider cost optimization?" → BAD
- "Does the plan discuss testing?" → BAD

EXAMPLES OF GOOD ITEMS (demand specific values):
- "Does the plan specify the exact instance type (e.g., r6i.2xlarge) with RAM in GB, vCPU count, and per-hour spot price?" → GOOD
- "Does the plan include a worked cost calculation that multiplies instance cost × hours × instance count to produce a total dollar estimate?" → GOOD
- "Does the plan define at least 3 specific failure scenarios with for each: the detection mechanism, the automated recovery action, and the maximum acceptable recovery time?" → GOOD
- "Does the plan specify a numbered sequence of implementation steps where each step names the exact file, service, or component to create and what it depends on?" → GOOD

Task description:
${taskDescription}

Output as JSON:
{
  "task": "${taskName}",
  "items": [
    {"id": 1, "category": "...", "question": "Does the plan ...?"},
    ...
  ]
}`;
}

export function buildMergePrompt(taskName: string): string {
  return `Below are specificity-focused evaluation items generated independently by 3 AI models
for the ${taskName} task. Many overlap.

Your task:
1. Cluster by topic, keep the best-worded version — the one that most precisely defines what YES requires
2. Keep items unique to one model
3. Remove items that could be passed by a surface-level mention
4. Ensure all 8 categories have at least 2 items
5. Target 30-40 items total
6. Note provenance: [all-3], [opus+gpt], [opus-only], etc.

Output as JSON:
{
  "task": "${taskName}",
  "items": [
    {"id": 1, "category": "architecture-decisions", "question": "Does the plan ...?", "source": "all-3"},
    ...
  ],
  "mergeNotes": "Brief description of how items were merged"
}`;
}

export function buildStrictJudgePrompt(
  checklistText: string,
  planText: string,
): string {
  return `Read the plan carefully. For each item, answer YES or NO.

Answer YES ONLY if the plan contains ALL the specific information described
in the question — exact values, named technologies, concrete parameters,
or worked calculations as specified.

Answer NO if the plan:
- Mentions the topic but without the specific detail the question requires
- Uses generic language ("appropriate instance type" instead of a named type)
- Acknowledges the concern without providing implementable parameters
- Provides some but not all of the specific information required

Provide a one-sentence justification citing the specific content found (or noting its absence).

CHECKLIST:
${checklistText}

PLAN:
${planText}

Output as JSON:
{
  "items": [
    {"id": 1, "answer": "YES", "justification": "Plan specifies r6i.2xlarge with 64GB RAM..."},
    ...
  ]
}`;
}

// ── Previous CheckEval scores for comparison ─────────────────────────────

/** Generic CheckEval (30 items) — majority-vote % */
export const GENERIC_SCORES: Record<string, Record<string, number>> = {
  star: { "star-c0": 63, "star-c3-simple": 83, "star-c3-teams": 87 },
  deepfri: { "deepfri-c0": 47, "deepfri-c3-simple": 67, "deepfri-c3-teams": 63 },
  daytrader: { "daytrader-c0": 40, "daytrader-c3-simple": 53, "daytrader-c3-teams": 60 },
};

/** Task-specific CheckEval (50-58 items) — majority-vote scores */
export const TASK_SPECIFIC_SCORES: Record<string, Record<string, { readonly score: number; readonly total: number }>> = {
  star: {
    "star-c0": { score: 50, total: 57 },
    "star-c3-simple": { score: 57, total: 57 },
    "star-c3-teams": { score: 57, total: 57 },
  },
  deepfri: {
    "deepfri-c0": { score: 41, total: 50 },
    "deepfri-c3-simple": { score: 44, total: 50 },
    "deepfri-c3-teams": { score: 47, total: 50 },
  },
  daytrader: {
    "daytrader-c0": { score: 47, total: 58 },
    "daytrader-c3-simple": { score: 52, total: 58 },
    "daytrader-c3-teams": { score: 54, total: 58 },
  },
};

/** Source provenance mapping */
type ChecklistSource = "opus" | "gpt" | "gemini" | "merged" | "human";

export const SOURCE_MAP: Record<string, ChecklistSource> = {
  "all-3": "merged",
  "opus+gpt": "merged",
  "opus+gemini": "merged",
  "gpt+gemini": "merged",
  "gpt+opus": "merged",
  "gemini+opus": "merged",
  "gemini+gpt": "merged",
  "opus-only": "opus",
  "gpt-only": "gpt",
  "gemini-only": "gemini",
};
