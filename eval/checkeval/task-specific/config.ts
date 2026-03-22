/**
 * Configuration and helpers for task-specific CheckEval.
 *
 * Defines tasks, plans, judges, prompts, and shared utility functions
 * used by the main runner script.
 */

// ── Task definitions ─────────────────────────────────────────────────────

export interface TaskDef {
  readonly name: "star" | "deepfri" | "daytrader";
  readonly promptPath: string;
  readonly sourceSummary: string;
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
    sourceSummary:
      "SLURM-based RNA-seq pipeline processing 7,250 SRA samples across 20 tissue types " +
      "(~17TB). Three stages: SRA download + FASTQ conversion, STAR alignment (needs 30GB+ " +
      "RAM for genome index), DESeq2 normalization. Target: migrate to AWS.",
    plans: [
      { id: "star-c0", path: "eval/experiments/star-pipeline-opus-v3/c0/plan-baseline.md" },
      { id: "star-c3-simple", path: "eval/experiments/star-pipeline-opus-v3/c3/merged-plan.md" },
      { id: "star-c3-teams", path: "eval/experiments/star-pipeline-opus-v3/c3-teams/merged-plan.md" },
    ],
  },
  {
    name: "deepfri",
    promptPath: "eval/experiments/deepfri-opus-v5/prompt.md",
    sourceSummary:
      "TensorFlow GCN model for protein function prediction. Takes protein sequence + 3D " +
      "contact maps as input. Currently single-protein inference only. Target: scale to " +
      "200K+ proteins from metagenomics (UHGP). Must handle structure lookup, contact map " +
      "generation, batched inference, interpretability via GradCAM.",
    plans: [
      { id: "deepfri-c0", path: "eval/experiments/deepfri-opus-v5/results/c0/plan-baseline.md" },
      { id: "deepfri-c3-simple", path: "eval/experiments/deepfri-opus-v5/results/c3/merged-plan.md" },
      { id: "deepfri-c3-teams", path: "eval/experiments/deepfri-opus-v5/results/c3-teams/merged-plan.md" },
    ],
  },
  {
    name: "daytrader",
    promptPath: "eval/experiments/daytrader-opus-v2/prompt.md",
    sourceSummary:
      "Java EE 7 monolithic stock trading application on WebSphere Liberty. Uses EJBs, JPA " +
      "entities, JSF pages, JMS messaging, JDBC datasources, Derby/DB2. 5 Maven modules. " +
      "Target: decompose into microservices architecture.",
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
  { name: "Claude Sonnet", modelId: "claude-sonnet-4-20250514", family: "claude", fileName: "sonnet" },
  { name: "Claude Opus", modelId: "claude-opus-4-6", family: "claude", fileName: "opus" },
  { name: "Gemini 2.5 Pro", modelId: "gemini-2.5-pro", family: "gemini", fileName: "gemini" },
  { name: "GPT-4o", modelId: "gpt-4o", family: "openai", fileName: "gpt4o" },
  { name: "o3", modelId: "o3", family: "openai", fileName: "o3", fallback: "o3-mini" },
] as const;

// ── Prompt templates ─────────────────────────────────────────────────────

export const TASK_SPECIFIC_CATEGORIES = [
  "architecture-decisions",
  "data-management",
  "error-handling",
  "cost-and-resources",
  "implementation-sequencing",
  "testing-and-validation",
  "operational-concerns",
  "domain-specific",
] as const;

export function buildGenerationPrompt(
  taskName: string,
  taskDescription: string,
  sourceSummary: string,
): string {
  return `You are a senior software architect reviewing migration/scalability plans.
Given the following task description and source code summary, generate
YES/NO evaluation questions organized by category.

Rules:
- Questions must be PROBLEM-DRIVEN — test whether the plan addresses
  challenges that ANY valid solution MUST address for this specific task
- DO NOT reference any specific solution, tool, or approach
- Each question should be answerable by reading the plan alone
- Questions should distinguish a thoughtful plan from a superficial one
- Generate as many questions as the task complexity warrants — do not
  artificially limit the count

Categories (generate 3-8 questions per category depending on relevance):
1. architecture-decisions: Service boundaries, component decomposition, key architectural choices
2. data-management: Storage, data migration, consistency, schema design
3. error-handling: Failure modes specific to THIS task, recovery strategies
4. cost-and-resources: Resource sizing, cost drivers specific to THIS workload
5. implementation-sequencing: Migration/build order, dependencies, milestones
6. testing-and-validation: How to verify THIS specific system works correctly
7. operational-concerns: Monitoring, deployment, scaling specific to THIS workload
8. domain-specific: Technical concerns unique to THIS domain

Task description:
${taskDescription}

Source code summary:
${sourceSummary}

Output as JSON:
{
  "task": "${taskName}",
  "items": [
    {"id": 1, "category": "architecture-decisions", "question": "Does the plan ...?"},
    ...
  ]
}`;
}

export function buildMergePrompt(taskName: string): string {
  return `Below are task-specific evaluation items generated independently by 3 AI models
for the ${taskName} task. Many overlap.

Your task:
1. Cluster by topic, keep the best-worded version of overlapping items
2. Keep items unique to one model — they represent diverse problem perspectives
3. Remove items that are too generic (any plan would pass) or that assume a specific solution
4. Ensure all 8 categories have at least 2 items
5. Do NOT cap the total — let task complexity determine the count
6. For each item, note provenance: [all-3], [opus+gpt], [opus-only], etc.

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

// ── Generic CheckEval scores for comparison ──────────────────────────────

export const GENERIC_SCORES: Record<string, Record<string, number>> = {
  star: { "star-c0": 63, "star-c3-simple": 83, "star-c3-teams": 87 },
  deepfri: { "deepfri-c0": 47, "deepfri-c3-simple": 67, "deepfri-c3-teams": 63 },
  daytrader: { "daytrader-c0": 40, "daytrader-c3-simple": 53, "daytrader-c3-teams": 60 },
};
