/**
 * Granular evaluation: BSM Constraint Satisfaction + G-Eval per-dimension scoring.
 *
 * Evaluates C3 and C3-holistic plans across 3 tasks (DayTrader, STAR, DeepFRI).
 * - BSM: checks coverage of required items from each task prompt
 * - G-Eval: independent scoring on 4 dimensions (coherence, consistency, relevance, specificity)
 *
 * Total judge calls: 3 tasks x 2 plans x 2 eval types = 12 calls.
 */

import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ── Paths ──────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Types ──────────────────────────────────────────────────────────────────

interface BsmItem {
  readonly id: number;
  readonly item: string;
  readonly verdict: "YES" | "PARTIAL" | "NO";
  readonly evidence: string;
}

interface BsmScore {
  readonly yes: number;
  readonly partial: number;
  readonly no: number;
  readonly total: number;
}

interface BsmResponse {
  readonly items: readonly BsmItem[];
  readonly score: BsmScore;
}

interface BsmResult {
  readonly task: string;
  readonly planLabel: string;
  readonly response: BsmResponse;
  readonly coverageScore: number;
  readonly rawText: string;
}

interface GevalDimension {
  readonly score: number;
  readonly justification: string;
}

interface GevalResponse {
  readonly coherence: GevalDimension;
  readonly consistency: GevalDimension;
  readonly relevance: GevalDimension;
  readonly specificity: GevalDimension;
  readonly total: number;
}

interface GevalResult {
  readonly task: string;
  readonly planLabel: string;
  readonly response: GevalResponse;
  readonly rawText: string;
}

// ── Task Definitions ───────────────────────────────────────────────────────

interface RequiredItem {
  readonly id: number;
  readonly text: string;
}

interface TaskDef {
  readonly name: string;
  readonly promptPath: string;
  readonly judgeDir: string;
  readonly requiredItems: readonly RequiredItem[];
  readonly plans: readonly {
    readonly label: string;
    readonly fileLabel: string;
    readonly path: string;
  }[];
}

const STAR_ITEMS: readonly RequiredItem[] = [
  { id: 1, text: "Pipeline orchestration: how jobs are scheduled, dependencies between steps, handling per-sample parallelism" },
  { id: 2, text: "Resource management: memory allocation, storage provisioning, instance/container sizing for AWS" },
  { id: 3, text: "Error handling: what to do when alignment fails, when mapping rates are too low, when downloads are interrupted" },
  { id: 4, text: "Data flow: how files move between stages, temporary storage lifecycle, cleanup of intermediates" },
  { id: 5, text: "Index distribution: how the large STAR genome index is made available to workers" },
  { id: 6, text: "Quality filtering: when and how to discard low-quality samples" },
  { id: 7, text: "Cost estimation: approximate compute and storage costs for the full dataset" },
  { id: 8, text: "Testing approach: how to validate the pipeline on a small subset before full-scale execution" },
];

const DEEPFRI_ITEMS: readonly RequiredItem[] = [
  { id: 1, text: "Architecture for handling proteins without known 3D structures at metagenomics scale" },
  { id: 2, text: "Strategies for leveraging protein structures for novel microbial targets without de novo predictions" },
  { id: 3, text: "Inference optimization for processing 200K+ proteins" },
  { id: 4, text: "CLI and packaging design for biologist end-users" },
  { id: 5, text: "Interpretability: how to make GCN predictions biologically meaningful and verifiable" },
  { id: 6, text: "Integration with existing bioinformatics annotation workflows" },
  { id: 7, text: "Modularity: the architecture should support future extension to protein-protein interaction features" },
  { id: 8, text: "Testing and validation approach" },
  { id: 9, text: "Resource requirements and performance targets for both minimal and full hardware configurations" },
];

const DAYTRADER_ITEMS: readonly RequiredItem[] = [
  { id: 1, text: "Service decomposition: decompose the monolith into independently deployable microservices" },
  { id: 2, text: "Independent scaling of high-traffic components (quote retrieval, order processing)" },
  { id: 3, text: "Fault isolation: a failure in order processing should not affect quote retrieval" },
  { id: 4, text: "Independent development and deployment cycles per service" },
  { id: 5, text: "Real-time streaming: market data streamed to 3 regional data centers with <100ms latency budget" },
  { id: 6, text: "GDPR compliance: EU data residency + right to erasure across all services" },
  { id: 7, text: "Legacy integration: COBOL settlement system adapter with fixed-width file exchange" },
  { id: 8, text: "Zero-downtime migration: incremental strangler fig pattern with monolith/microservice coexistence" },
  { id: 9, text: "Target platform: Kubernetes + Istio with health checks, circuit breakers, and distributed tracing (OpenTelemetry)" },
  { id: 10, text: "Data strategy: database per service, event-driven communication, handling distributed transactions" },
  { id: 11, text: "Risk mitigation: identified risks and mitigation strategies" },
  { id: 12, text: "Implementation sequencing: phased rollout plan with clear ordering" },
];

// ── Helpers ─────────────────────────────────────────────────────────────────

function extractJson<T>(text: string): T {
  const codeBlockMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const jsonStr = codeBlockMatch ? codeBlockMatch[1].trim() : text.trim();

  const start = jsonStr.indexOf("{");
  const end = jsonStr.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error(`No JSON object found in response:\n${text.slice(0, 500)}`);
  }
  return JSON.parse(jsonStr.slice(start, end + 1)) as T;
}

async function runJudgeOnce(prompt: string, runLabel: string): Promise<string> {
  let responseText = "";

  for await (const msg of query({
    prompt,
    options: {
      model: "claude-sonnet-4-20250514",
      maxTurns: 3,
      tools: [],
      permissionMode: "bypassPermissions" as const,
      allowDangerouslySkipPermissions: true,
      settingSources: [],
      persistSession: false,
      env: {
        ...process.env,
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: "16000",
        CLAUDECODE: "",
      },
    },
  })) {
    if (
      msg.type === "assistant" &&
      "message" in msg &&
      (msg as any).message?.content
    ) {
      const textBlocks: string = (msg as any).message.content
        .filter((b: any) => b.type === "text")
        .map((b: any) => b.text as string)
        .join("\n");
      if (textBlocks) {
        responseText += textBlocks;
      }
    }
  }

  return responseText;
}

const MAX_RETRIES = 3;

async function runJudge(prompt: string, runLabel: string): Promise<string> {
  console.log(`\n--- Running ${runLabel} ---`);

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const responseText = await runJudgeOnce(prompt, runLabel);
    if (responseText.length > 0) {
      console.log(`${runLabel} complete (attempt ${attempt}). Response length: ${responseText.length}`);
      return responseText;
    }
    console.log(`${runLabel} attempt ${attempt} returned empty response, retrying...`);
  }

  throw new Error(`${runLabel}: all ${MAX_RETRIES} attempts returned empty response`);
}

function computeCoverageScore(score: BsmScore): number {
  return (score.yes + 0.5 * score.partial) / score.total;
}

// ── BSM Prompt Builder ─────────────────────────────────────────────────────

function buildBsmPrompt(
  taskDescription: string,
  requiredItems: readonly RequiredItem[],
  plan: string,
): string {
  const itemsList = requiredItems
    .map((item) => `${item.id}. ${item.text}`)
    .join("\n");

  return `You are assessing an SE plan for completeness against required items.

TASK:
${taskDescription}

REQUIRED ITEMS (from the task prompt):
${itemsList}

PLAN TO ASSESS:
${plan}

For EACH required item, answer:
- YES: the plan addresses this item with a concrete, implementable approach
- PARTIAL: the plan mentions this but is vague or incomplete
- NO: the plan does not address this item

Output as JSON:
{
  "items": [
    {"id": 1, "item": "...", "verdict": "YES|PARTIAL|NO", "evidence": "brief quote or explanation"},
    ...
  ],
  "score": {"yes": N, "partial": N, "no": N, "total": N}
}`;
}

// ── G-Eval Prompt Builder ──────────────────────────────────────────────────

function buildGevalPrompt(plan: string): string {
  return `Score this SE plan on a scale of 1-5 for each dimension. Provide a brief justification for each score.

PLAN:
${plan}

DIMENSIONS:
1. COHERENCE (1-5): Is the plan logically organized? Do sections flow naturally? Is there a clear structure?
2. CONSISTENCY (1-5): Are there any contradictions within the plan? Do all parts align?
3. RELEVANCE (1-5): Does the plan focus on what matters for the task? Is there irrelevant content?
4. SPECIFICITY (1-5): Are recommendations concrete and implementable, or vague and generic?

Output as JSON:
{
  "coherence": {"score": N, "justification": "..."},
  "consistency": {"score": N, "justification": "..."},
  "relevance": {"score": N, "justification": "..."},
  "specificity": {"score": N, "justification": "..."},
  "total": N
}`;
}

// ── Run BSM for a single plan ──────────────────────────────────────────────

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function runBsm(
  taskName: string,
  taskDescription: string,
  requiredItems: readonly RequiredItem[],
  planLabel: string,
  planPath: string,
  judgeDir: string,
  fileLabel: string,
): Promise<BsmResult> {
  const outputPath = join(judgeDir, `${fileLabel}-bsm-constraint.json`);

  // Idempotency: reuse existing result if available
  if (await fileExists(outputPath)) {
    console.log(`  BSM ${taskName} ${planLabel}: reusing existing ${outputPath}`);
    const existing = JSON.parse(await readFile(outputPath, "utf-8")) as BsmResult;
    console.log(`  BSM ${taskName} ${planLabel}: coverage=${existing.coverageScore.toFixed(3)} (YES=${existing.response.score.yes}, PARTIAL=${existing.response.score.partial}, NO=${existing.response.score.no})`);
    return existing;
  }

  const plan = await readFile(planPath, "utf-8");
  const prompt = buildBsmPrompt(taskDescription, requiredItems, plan);

  // Retry on both empty responses and JSON parse failures
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const rawText = await runJudge(prompt, `BSM ${taskName} ${planLabel}`);
    try {
      const response = extractJson<BsmResponse>(rawText);
      const coverageScore = computeCoverageScore(response.score);

      const result: BsmResult = {
        task: taskName,
        planLabel,
        response,
        coverageScore,
        rawText,
      };

      await writeFile(
        outputPath,
        JSON.stringify(result, null, 2) + "\n",
      );

      console.log(`  BSM ${taskName} ${planLabel}: coverage=${coverageScore.toFixed(3)} (YES=${response.score.yes}, PARTIAL=${response.score.partial}, NO=${response.score.no})`);
      return result;
    } catch (err) {
      console.log(`  BSM ${taskName} ${planLabel}: attempt ${attempt} failed to parse JSON (response length: ${rawText.length}), retrying...`);
      if (attempt === MAX_RETRIES) throw err;
    }
  }

  // Unreachable but TypeScript requires it
  throw new Error(`BSM ${taskName} ${planLabel}: all retries exhausted`);
}

// ── Run G-Eval for a single plan ───────────────────────────────────────────

async function runGeval(
  taskName: string,
  planLabel: string,
  planPath: string,
  judgeDir: string,
  fileLabel: string,
): Promise<GevalResult> {
  const outputPath = join(judgeDir, `${fileLabel}-geval.json`);

  // Idempotency: reuse existing result if available
  if (await fileExists(outputPath)) {
    console.log(`  G-Eval ${taskName} ${planLabel}: reusing existing ${outputPath}`);
    const existing = JSON.parse(await readFile(outputPath, "utf-8")) as GevalResult;
    console.log(`  G-Eval ${taskName} ${planLabel}: coherence=${existing.response.coherence.score} consistency=${existing.response.consistency.score} relevance=${existing.response.relevance.score} specificity=${existing.response.specificity.score} total=${existing.response.total}`);
    return existing;
  }

  const plan = await readFile(planPath, "utf-8");
  const prompt = buildGevalPrompt(plan);

  // Retry on both empty responses and JSON parse failures
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const rawText = await runJudge(prompt, `G-Eval ${taskName} ${planLabel}`);
    try {
      const response = extractJson<GevalResponse>(rawText);

      const result: GevalResult = {
        task: taskName,
        planLabel,
        response,
        rawText,
      };

      await writeFile(
        outputPath,
        JSON.stringify(result, null, 2) + "\n",
      );

      console.log(`  G-Eval ${taskName} ${planLabel}: coherence=${response.coherence.score} consistency=${response.consistency.score} relevance=${response.relevance.score} specificity=${response.specificity.score} total=${response.total}`);
      return result;
    } catch (err) {
      console.log(`  G-Eval ${taskName} ${planLabel}: attempt ${attempt} failed to parse JSON (response length: ${rawText.length}), retrying...`);
      if (attempt === MAX_RETRIES) throw err;
    }
  }

  // Unreachable but TypeScript requires it
  throw new Error(`G-Eval ${taskName} ${planLabel}: all retries exhausted`);
}

// ── Build Tasks ────────────────────────────────────────────────────────────

function buildTasks(): readonly TaskDef[] {
  const daytraderBase = join(__dirname, "daytrader");
  const starBase = join(__dirname, "star-pipeline");
  const deepfriBase = join(__dirname, "deepfri");

  return [
    {
      name: "DayTrader",
      promptPath: join(daytraderBase, "prompt.md"),
      judgeDir: join(daytraderBase, "results", "judge"),
      requiredItems: DAYTRADER_ITEMS,
      plans: [
        {
          label: "C3",
          fileLabel: "c3",
          path: join(daytraderBase, "results", "c3", "merged-plan.md"),
        },
        {
          label: "C3-holistic",
          fileLabel: "c3h",
          path: join(daytraderBase, "results", "c3-holistic", "merged-plan.md"),
        },
      ],
    },
    {
      name: "STAR",
      promptPath: join(starBase, "prompt.md"),
      judgeDir: join(starBase, "results", "judge"),
      requiredItems: STAR_ITEMS,
      plans: [
        {
          label: "C3",
          fileLabel: "c3",
          path: join(starBase, "results", "c3", "merged-plan.md"),
        },
        {
          label: "C3-holistic",
          fileLabel: "c3h",
          path: join(starBase, "results", "c3-holistic", "merged-plan.md"),
        },
      ],
    },
    {
      name: "DeepFRI",
      promptPath: join(deepfriBase, "prompt.md"),
      judgeDir: join(deepfriBase, "results", "judge"),
      requiredItems: DEEPFRI_ITEMS,
      plans: [
        {
          label: "C3",
          fileLabel: "c3",
          path: join(deepfriBase, "results", "c3", "merged-plan.md"),
        },
        {
          label: "C3-holistic",
          fileLabel: "c3h",
          path: join(deepfriBase, "results", "c3-holistic", "merged-plan.md"),
        },
      ],
    },
  ];
}

// ── Summary Generation ─────────────────────────────────────────────────────

interface TaskBsmSummary {
  readonly task: string;
  readonly c3Coverage: number;
  readonly c3hCoverage: number;
  readonly delta: number;
  readonly c3Items: readonly BsmItem[];
  readonly c3hItems: readonly BsmItem[];
}

interface TaskGevalSummary {
  readonly task: string;
  readonly c3: GevalResponse;
  readonly c3h: GevalResponse;
}

function generateSummaryMarkdown(
  bsmSummaries: readonly TaskBsmSummary[],
  gevalSummaries: readonly TaskGevalSummary[],
): string {
  const lines: string[] = [];

  lines.push("# Granular Assessment: C3 vs C3-holistic");
  lines.push("");
  lines.push("BSM Constraint Satisfaction (Saha et al., NAACL 2024) + G-Eval Per-Dimension Scoring (Liu et al., 2023).");
  lines.push("");
  lines.push("---");
  lines.push("");

  // BSM Summary Table
  lines.push("## BSM Constraint Satisfaction");
  lines.push("");
  lines.push("Coverage Score = (YES + 0.5 * PARTIAL) / total items.");
  lines.push("");
  lines.push("| Task | Items | C3 Coverage | C3-holistic Coverage | Delta |");
  lines.push("|------|-------|-------------|---------------------|-------|");
  for (const s of bsmSummaries) {
    const totalItems = s.c3Items.length;
    const c3Pct = (s.c3Coverage * 100).toFixed(1);
    const c3hPct = (s.c3hCoverage * 100).toFixed(1);
    const delta = ((s.c3Coverage - s.c3hCoverage) * 100).toFixed(1);
    const sign = s.delta > 0 ? "+" : "";
    lines.push(`| ${s.task} | ${totalItems} | ${c3Pct}% | ${c3hPct}% | ${sign}${delta}pp |`);
  }
  lines.push("");

  // BSM Per-Item Detail Tables
  lines.push("### Per-Item Detail");
  lines.push("");
  for (const s of bsmSummaries) {
    lines.push(`#### ${s.task}`);
    lines.push("");
    lines.push("| # | Item | C3 | C3-holistic |");
    lines.push("|---|------|----|-------------|");
    for (let i = 0; i < s.c3Items.length; i++) {
      const c3Item = s.c3Items[i];
      const c3hItem = s.c3hItems[i];
      lines.push(`| ${c3Item.id} | ${c3Item.item} | ${c3Item.verdict} | ${c3hItem.verdict} |`);
    }
    lines.push("");
  }

  lines.push("---");
  lines.push("");

  // G-Eval Summary Table
  lines.push("## G-Eval Per-Dimension Scoring (1-5 each, /20 total)");
  lines.push("");
  lines.push("| Task | Plan | Coherence | Consistency | Relevance | Specificity | Total |");
  lines.push("|------|------|-----------|-------------|-----------|-------------|-------|");
  for (const s of gevalSummaries) {
    lines.push(`| ${s.task} | C3 | ${s.c3.coherence.score} | ${s.c3.consistency.score} | ${s.c3.relevance.score} | ${s.c3.specificity.score} | ${s.c3.total}/20 |`);
    lines.push(`| | C3-h | ${s.c3h.coherence.score} | ${s.c3h.consistency.score} | ${s.c3h.relevance.score} | ${s.c3h.specificity.score} | ${s.c3h.total}/20 |`);
  }
  lines.push("");

  // G-Eval Justification Details
  lines.push("### G-Eval Justifications");
  lines.push("");
  for (const s of gevalSummaries) {
    lines.push(`#### ${s.task}`);
    lines.push("");
    for (const dim of ["coherence", "consistency", "relevance", "specificity"] as const) {
      lines.push(`**${dim.charAt(0).toUpperCase() + dim.slice(1)}**`);
      lines.push(`- C3 (${s.c3[dim].score}/5): ${s.c3[dim].justification}`);
      lines.push(`- C3-h (${s.c3h[dim].score}/5): ${s.c3h[dim].justification}`);
      lines.push("");
    }
  }

  lines.push("---");
  lines.push("");

  // Analysis
  lines.push("## Analysis");
  lines.push("");

  // BSM analysis
  const allC3Higher = bsmSummaries.every((s) => s.c3Coverage > s.c3hCoverage);
  const allC3hHigher = bsmSummaries.every((s) => s.c3hCoverage > s.c3Coverage);

  lines.push("### BSM Constraint Coverage");
  lines.push("");
  if (allC3Higher) {
    lines.push("C3 (per-dimension merge) achieves higher constraint coverage than C3-holistic across all tasks. This suggests that dimension decomposition forces the merge to systematically address each required aspect of the plan, reducing the likelihood of missing constraints.");
  } else if (allC3hHigher) {
    lines.push("C3-holistic achieves higher constraint coverage than C3 across all tasks. Dimension decomposition does not appear to improve constraint satisfaction; a holistic merge is sufficient.");
  } else {
    lines.push("Results are mixed across tasks. Dimension decomposition's effect on constraint coverage depends on the task characteristics.");
    for (const s of bsmSummaries) {
      const winner = s.c3Coverage > s.c3hCoverage ? "C3" : s.c3Coverage < s.c3hCoverage ? "C3-holistic" : "tie";
      lines.push(`- **${s.task}**: ${winner} (C3=${(s.c3Coverage * 100).toFixed(1)}% vs C3-h=${(s.c3hCoverage * 100).toFixed(1)}%)`);
    }
  }
  lines.push("");

  // G-Eval analysis
  lines.push("### G-Eval Dimensional Quality");
  lines.push("");
  for (const s of gevalSummaries) {
    const c3Total = s.c3.total;
    const c3hTotal = s.c3h.total;
    const winner = c3Total > c3hTotal ? "C3" : c3Total < c3hTotal ? "C3-holistic" : "tie";
    lines.push(`- **${s.task}**: ${winner} wins overall (C3=${c3Total}/20 vs C3-h=${c3hTotal}/20)`);

    // Per-dimension comparison
    for (const dim of ["coherence", "consistency", "relevance", "specificity"] as const) {
      const diff = s.c3[dim].score - s.c3h[dim].score;
      if (diff !== 0) {
        const dimWinner = diff > 0 ? "C3" : "C3-h";
        lines.push(`  - ${dim}: ${dimWinner} +${Math.abs(diff)}`);
      }
    }
  }
  lines.push("");

  return lines.join("\n");
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const tasks = buildTasks();
  const bsmSummaries: TaskBsmSummary[] = [];
  const gevalSummaries: TaskGevalSummary[] = [];

  for (const task of tasks) {
    console.log(`\n${"#".repeat(70)}`);
    console.log(`# TASK: ${task.name}`);
    console.log("#".repeat(70));

    await mkdir(task.judgeDir, { recursive: true });

    const taskDescription = await readFile(task.promptPath, "utf-8");

    // ── BSM for both plans ────────────────────────────────────────────────
    console.log(`\n--- BSM Constraint Satisfaction: ${task.name} ---`);

    const bsmResults: BsmResult[] = [];
    for (const plan of task.plans) {
      const result = await runBsm(
        task.name,
        taskDescription,
        task.requiredItems,
        plan.label,
        plan.path,
        task.judgeDir,
        plan.fileLabel,
      );
      bsmResults.push(result);
    }

    const c3Bsm = bsmResults.find((r) => r.planLabel === "C3")!;
    const c3hBsm = bsmResults.find((r) => r.planLabel === "C3-holistic")!;

    bsmSummaries.push({
      task: task.name,
      c3Coverage: c3Bsm.coverageScore,
      c3hCoverage: c3hBsm.coverageScore,
      delta: c3Bsm.coverageScore - c3hBsm.coverageScore,
      c3Items: c3Bsm.response.items,
      c3hItems: c3hBsm.response.items,
    });

    // ── G-Eval for both plans ─────────────────────────────────────────────
    console.log(`\n--- G-Eval Per-Dimension: ${task.name} ---`);

    const gevalResults: GevalResult[] = [];
    for (const plan of task.plans) {
      const result = await runGeval(
        task.name,
        plan.label,
        plan.path,
        task.judgeDir,
        plan.fileLabel,
      );
      gevalResults.push(result);
    }

    const c3Geval = gevalResults.find((r) => r.planLabel === "C3")!;
    const c3hGeval = gevalResults.find((r) => r.planLabel === "C3-holistic")!;

    gevalSummaries.push({
      task: task.name,
      c3: c3Geval.response,
      c3h: c3hGeval.response,
    });
  }

  // ── Print overall summary ──────────────────────────────────────────────

  console.log(`\n${"=".repeat(70)}`);
  console.log("GRANULAR ASSESSMENT SUMMARY");
  console.log("=".repeat(70));

  console.log("\n  BSM Constraint Satisfaction:");
  console.log("  Task       | C3 Coverage | C3-h Coverage | Delta");
  console.log("  -----------+-------------+---------------+------");
  for (const s of bsmSummaries) {
    const c3Pct = (s.c3Coverage * 100).toFixed(1);
    const c3hPct = (s.c3hCoverage * 100).toFixed(1);
    const delta = ((s.delta) * 100).toFixed(1);
    const sign = s.delta > 0 ? "+" : "";
    console.log(`  ${s.task.padEnd(10)} | ${c3Pct.padStart(10)}% | ${c3hPct.padStart(12)}% | ${sign}${delta}pp`);
  }

  console.log("\n  G-Eval Per-Dimension (1-5 each, /20 total):");
  console.log("  Task       | Plan | Coh | Con | Rel | Spe | Total");
  console.log("  -----------+------+-----+-----+-----+-----+------");
  for (const s of gevalSummaries) {
    console.log(`  ${s.task.padEnd(10)} | C3   |  ${s.c3.coherence.score}  |  ${s.c3.consistency.score}  |  ${s.c3.relevance.score}  |  ${s.c3.specificity.score}  | ${s.c3.total}/20`);
    console.log(`  ${"".padEnd(10)} | C3-h |  ${s.c3h.coherence.score}  |  ${s.c3h.consistency.score}  |  ${s.c3h.relevance.score}  |  ${s.c3h.specificity.score}  | ${s.c3h.total}/20`);
  }

  console.log("\n" + "=".repeat(70));

  // ── Save summary markdown ───────────────────────────────────────────────

  const summaryMd = generateSummaryMarkdown(bsmSummaries, gevalSummaries);
  const summaryPath = join(__dirname, "granular-eval-summary.md");
  await writeFile(summaryPath, summaryMd + "\n");
  console.log(`\nSummary saved to: ${summaryPath}`);

  // ── Save raw results JSON ───────────────────────────────────────────────

  const allResults = {
    timestamp: new Date().toISOString(),
    bsmSummaries,
    gevalSummaries,
  };
  const resultsPath = join(__dirname, "granular-eval-results.json");
  await writeFile(resultsPath, JSON.stringify(allResults, null, 2) + "\n");
  console.log(`Results saved to: ${resultsPath}`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
