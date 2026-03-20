/**
 * Judge assessment for STAR pipeline opus v2 no-papers.
 *
 * Pairwise comparisons (each with 2 position-randomized runs):
 *   1. C0-v2-np vs C3-v2-np (tag: "c0v2np-vs-c3v2np")
 *   2. C3-simple-v2-np vs C3-teams-v2-np (tag: "c3simple-v2np-vs-c3teams-v2np")
 *   3. C3-v2 (with papers) vs C3-v2-np (tag: "c3v2-vs-c3v2np")
 *   4. C3-v1-np (old config) vs C3-v2-np (tag: "c3v1np-vs-c3v2np")
 *
 * Plus G-Score on C0-v2-np and C3-v2-np.
 *
 * Judge model: claude-sonnet-4-20250514
 */

import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ── Paths ──────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(__dirname, "results");
const JUDGE_DIR = join(RESULTS_DIR, "judge");
const JUDGE_TEMPLATE = join(__dirname, "judge-prompt.md");

// Cross-experiment paths
const V2_WITH_PAPERS_DIR = join(
  __dirname,
  "..",
  "star-pipeline-opus-v2",
  "results",
);
const V1_NO_PAPERS_DIR = join(
  __dirname,
  "..",
  "star-pipeline-opus-no-papers",
  "results",
);

// ── Types ──────────────────────────────────────────────────────────────────

interface DimensionScores {
  readonly completeness: number;
  readonly actionability: number;
  readonly consistency: number;
  readonly coverageBreadth: number;
  readonly technicalDepth: number;
  readonly scientificRigor: number;
  readonly scalabilityDesign: number;
  readonly costAwareness: number;
  readonly reproducibility: number;
  readonly riskMitigation: number;
}

interface JudgeResponse {
  readonly planA: DimensionScores;
  readonly planB: DimensionScores;
  readonly overallPreference: "A" | "B" | "tie";
  readonly reasoning: string;
}

interface JudgeResult {
  readonly run: number;
  readonly planALabel: string;
  readonly planBLabel: string;
  readonly response: JudgeResponse;
  readonly rawText: string;
}

interface GDimension {
  readonly score: number;
  readonly justification: string;
}

interface GResponse {
  readonly coherence: GDimension;
  readonly consistency: GDimension;
  readonly relevance: GDimension;
  readonly specificity: GDimension;
  readonly total: number;
}

interface GResult {
  readonly planLabel: string;
  readonly response: GResponse;
  readonly rawText: string;
}

interface Comparison {
  readonly leftLabel: string;
  readonly rightLabel: string;
  readonly leftPath: string;
  readonly rightPath: string;
  readonly tag: string;
}

interface ComparisonSummary {
  readonly tag: string;
  readonly leftLabel: string;
  readonly rightLabel: string;
  readonly leftAvg: DimensionScores;
  readonly rightAvg: DimensionScores;
  readonly leftTotal: number;
  readonly rightTotal: number;
  readonly pref1: string;
  readonly pref2: string;
  readonly positionBias: boolean;
}

// ── Constants ──────────────────────────────────────────────────────────────

const PAIRWISE_DIMS = [
  "completeness",
  "actionability",
  "consistency",
  "coverageBreadth",
  "technicalDepth",
  "scientificRigor",
  "scalabilityDesign",
  "costAwareness",
  "reproducibility",
  "riskMitigation",
] as const;

const MAX_PAIRWISE_SCORE = PAIRWISE_DIMS.length * 5; // 50

const MAX_RETRIES = 3;

// ── Helpers ────────────────────────────────────────────────────────────────

function buildPairwisePrompt(
  template: string,
  planA: string,
  planB: string,
): string {
  return template.replace("{PLAN_A}", planA).replace("{PLAN_B}", planB);
}

function extractJson<T>(text: string): T {
  const codeBlockMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const jsonStr = codeBlockMatch ? codeBlockMatch[1].trim() : text.trim();

  const start = jsonStr.indexOf("{");
  const end = jsonStr.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error(
      `No JSON object found in response:\n${text.slice(0, 500)}`,
    );
  }
  return JSON.parse(jsonStr.slice(start, end + 1)) as T;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function runJudgeOnce(prompt: string): Promise<string> {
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

async function runJudgeCall(
  prompt: string,
  runLabel: string,
): Promise<string> {
  console.log(`\n--- Running ${runLabel} ---`);

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const responseText = await runJudgeOnce(prompt);
    if (responseText.length > 0) {
      console.log(
        `${runLabel} complete (attempt ${attempt}). Response length: ${responseText.length}`,
      );
      return responseText;
    }
    console.log(
      `${runLabel} attempt ${attempt} returned empty response, retrying...`,
    );
  }

  throw new Error(
    `${runLabel}: all ${MAX_RETRIES} attempts returned empty response`,
  );
}

function dimTotal(scores: DimensionScores): number {
  return PAIRWISE_DIMS.reduce((sum, dim) => sum + scores[dim], 0);
}

function avgScores(a: DimensionScores, b: DimensionScores): DimensionScores {
  const result: Record<string, number> = {};
  for (const dim of PAIRWISE_DIMS) {
    result[dim] = (a[dim] + b[dim]) / 2;
  }
  return result as unknown as DimensionScores;
}

function normalizePreference(
  rawPref: "A" | "B" | "tie",
  aIsLeft: boolean,
  leftLabel: string,
  rightLabel: string,
): string {
  if (rawPref === "tie") return "tie";
  if (aIsLeft) return rawPref === "A" ? leftLabel : rightLabel;
  return rawPref === "A" ? rightLabel : leftLabel;
}

// ── Pairwise Comparison ────────────────────────────────────────────────────

async function runComparison(
  template: string,
  comp: Comparison,
): Promise<ComparisonSummary> {
  const run1Path = join(JUDGE_DIR, `judge-${comp.tag}-run1.json`);
  const run2Path = join(JUDGE_DIR, `judge-${comp.tag}-run2.json`);

  let result1: JudgeResult;
  let result2: JudgeResult;

  if ((await fileExists(run1Path)) && (await fileExists(run2Path))) {
    console.log(`  Reusing existing results for ${comp.tag}`);
    result1 = JSON.parse(await readFile(run1Path, "utf-8")) as JudgeResult;
    result2 = JSON.parse(await readFile(run2Path, "utf-8")) as JudgeResult;
  } else {
    const [leftPlan, rightPlan] = await Promise.all([
      readFile(comp.leftPath, "utf-8"),
      readFile(comp.rightPath, "utf-8"),
    ]);

    // Run 1: left=A, right=B
    const prompt1 = buildPairwisePrompt(template, leftPlan, rightPlan);
    const raw1 = await runJudgeCall(
      prompt1,
      `${comp.tag} Run 1 (${comp.leftLabel}=A, ${comp.rightLabel}=B)`,
    );
    const response1 = extractJson<JudgeResponse>(raw1);
    result1 = {
      run: 1,
      planALabel: comp.leftLabel,
      planBLabel: comp.rightLabel,
      response: response1,
      rawText: raw1,
    };

    // Run 2: right=A, left=B (position swap)
    const prompt2 = buildPairwisePrompt(template, rightPlan, leftPlan);
    const raw2 = await runJudgeCall(
      prompt2,
      `${comp.tag} Run 2 (${comp.rightLabel}=A, ${comp.leftLabel}=B)`,
    );
    const response2 = extractJson<JudgeResponse>(raw2);
    result2 = {
      run: 2,
      planALabel: comp.rightLabel,
      planBLabel: comp.leftLabel,
      response: response2,
      rawText: raw2,
    };

    // Save individual results
    await writeFile(run1Path, JSON.stringify(result1, null, 2) + "\n");
    await writeFile(run2Path, JSON.stringify(result2, null, 2) + "\n");
  }

  // Normalize scores: map back to left/right regardless of position
  const leftRun1 = result1.response.planA; // Run 1: A=left
  const rightRun1 = result1.response.planB; // Run 1: B=right
  const rightRun2 = result2.response.planA; // Run 2: A=right
  const leftRun2 = result2.response.planB; // Run 2: B=left

  const leftAvg = avgScores(leftRun1, leftRun2);
  const rightAvg = avgScores(rightRun1, rightRun2);

  const pref1 = normalizePreference(
    result1.response.overallPreference,
    true,
    comp.leftLabel,
    comp.rightLabel,
  );
  const pref2 = normalizePreference(
    result2.response.overallPreference,
    false,
    comp.leftLabel,
    comp.rightLabel,
  );

  const summary: ComparisonSummary = {
    tag: comp.tag,
    leftLabel: comp.leftLabel,
    rightLabel: comp.rightLabel,
    leftAvg,
    rightAvg,
    leftTotal: dimTotal(leftAvg),
    rightTotal: dimTotal(rightAvg),
    pref1,
    pref2,
    positionBias: pref1 !== pref2,
  };

  // Print per-comparison summary
  console.log(`\n${"=".repeat(60)}`);
  console.log(`${comp.leftLabel} vs ${comp.rightLabel}`);
  console.log("=".repeat(60));
  console.log(
    `  Run 1 preference: ${pref1} | Run 2 preference: ${pref2}`,
  );
  console.log(
    `  Position bias: ${summary.positionBias ? "DETECTED" : "None"}`,
  );
  console.log(
    `  ${comp.leftLabel} total: ${summary.leftTotal.toFixed(1)}/${MAX_PAIRWISE_SCORE}`,
  );
  console.log(
    `  ${comp.rightLabel} total: ${summary.rightTotal.toFixed(1)}/${MAX_PAIRWISE_SCORE}`,
  );

  return summary;
}

// ── G-Score Assessment ─────────────────────────────────────────────────────

function buildGScoringPrompt(plan: string): string {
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

async function runGScoring(
  planLabel: string,
  planPath: string,
  fileLabel: string,
): Promise<GResult> {
  const outputPath = join(JUDGE_DIR, `${fileLabel}-gscoring.json`);

  // Idempotency: reuse existing result if available
  if (await fileExists(outputPath)) {
    console.log(`  G-Score ${planLabel}: reusing existing ${outputPath}`);
    const existing = JSON.parse(
      await readFile(outputPath, "utf-8"),
    ) as GResult;
    console.log(
      `  G-Score ${planLabel}: coherence=${existing.response.coherence.score} consistency=${existing.response.consistency.score} relevance=${existing.response.relevance.score} specificity=${existing.response.specificity.score} total=${existing.response.total}`,
    );
    return existing;
  }

  const plan = await readFile(planPath, "utf-8");
  const prompt = buildGScoringPrompt(plan);

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const rawText = await runJudgeCall(prompt, `G-Score ${planLabel}`);
    try {
      const response = extractJson<GResponse>(rawText);

      const result: GResult = {
        planLabel,
        response,
        rawText,
      };

      await writeFile(outputPath, JSON.stringify(result, null, 2) + "\n");

      console.log(
        `  G-Score ${planLabel}: coherence=${response.coherence.score} consistency=${response.consistency.score} relevance=${response.relevance.score} specificity=${response.specificity.score} total=${response.total}`,
      );
      return result;
    } catch (err) {
      console.log(
        `  G-Score ${planLabel}: attempt ${attempt} failed to parse JSON, retrying...`,
      );
      if (attempt === MAX_RETRIES) throw err;
    }
  }

  throw new Error(`G-Score ${planLabel}: all retries exhausted`);
}

// ── Summary formatting ─────────────────────────────────────────────────────

function buildSummaryMarkdown(
  summaries: readonly ComparisonSummary[],
  gResults: readonly GResult[],
): string {
  const lines: string[] = [];

  lines.push("# STAR Pipeline Opus v2 No-Papers: Assessment");
  lines.push("");
  lines.push(
    "Lenses: portability, reliability, performance, critical-review.",
  );
  lines.push(
    "Config: system prompt with context protection, 200 max turns, weighted dimensions, no papers in work_dir.",
  );
  lines.push("");
  lines.push("Generation model: claude-opus-4-20250514");
  lines.push("Judge model: claude-sonnet-4-20250514");
  lines.push(
    `10 dimensions scored on 1-5 scale (max total: ${MAX_PAIRWISE_SCORE}).`,
  );
  lines.push("");

  // Pairwise overview table
  lines.push("## Pairwise Judge Comparisons");
  lines.push("");
  lines.push(
    "| # | Comparison | Left Avg | Right Avg | Delta | Run 1 Pref | Run 2 Pref | Bias? |",
  );
  lines.push(
    "|---|-----------|----------|-----------|-------|-----------|-----------|-------|",
  );

  for (let i = 0; i < summaries.length; i++) {
    const s = summaries[i];
    const delta = s.rightTotal - s.leftTotal;
    const sign = delta > 0 ? "+" : "";
    const biasFlag = s.positionBias ? "YES" : "no";
    lines.push(
      `| ${i + 1} | ${s.leftLabel} vs ${s.rightLabel} | ${s.leftTotal.toFixed(1)}/${MAX_PAIRWISE_SCORE} | ${s.rightTotal.toFixed(1)}/${MAX_PAIRWISE_SCORE} | ${sign}${delta.toFixed(1)} | ${s.pref1} | ${s.pref2} | ${biasFlag} |`,
    );
  }

  // Dimension breakdown
  lines.push("");
  lines.push("## Dimension Breakdown");
  lines.push("");

  for (const s of summaries) {
    lines.push(`### ${s.leftLabel} vs ${s.rightLabel}`);
    lines.push("");
    lines.push(
      `| Dimension | ${s.leftLabel} | ${s.rightLabel} | Delta |`,
    );
    lines.push("|-----------|--------|---------|-------|");

    for (const dim of PAIRWISE_DIMS) {
      const lVal = s.leftAvg[dim];
      const rVal = s.rightAvg[dim];
      const d = rVal - lVal;
      const sign = d > 0 ? "+" : "";
      lines.push(
        `| ${dim} | ${lVal.toFixed(1)} | ${rVal.toFixed(1)} | ${sign}${d.toFixed(1)} |`,
      );
    }

    const totalDelta = s.rightTotal - s.leftTotal;
    const totalSign = totalDelta > 0 ? "+" : "";
    lines.push(
      `| **TOTAL** | **${s.leftTotal.toFixed(1)}** | **${s.rightTotal.toFixed(1)}** | **${totalSign}${totalDelta.toFixed(1)}** |`,
    );
    lines.push("");
    lines.push(
      `Preference: Run 1 = ${s.pref1}, Run 2 = ${s.pref2}${s.positionBias ? " (position bias detected)" : ""}`,
    );
    lines.push("");
  }

  // G-Score
  lines.push("## G-Score Per-Dimension Scoring");
  lines.push("");
  lines.push(
    "| Plan | Coherence | Consistency | Relevance | Specificity | Total |",
  );
  lines.push(
    "|------|-----------|-------------|-----------|-------------|-------|",
  );
  for (const g of gResults) {
    const r = g.response;
    lines.push(
      `| ${g.planLabel} | ${r.coherence.score}/5 | ${r.consistency.score}/5 | ${r.relevance.score}/5 | ${r.specificity.score}/5 | ${r.total}/20 |`,
    );
  }
  lines.push("");

  // Interpretation
  lines.push("## Interpretation");
  lines.push("");

  const c0VsC3 = summaries.find((s) => s.tag === "c0v2np-vs-c3v2np");
  const simpleVsTeams = summaries.find(
    (s) => s.tag === "c3simple-v2np-vs-c3teams-v2np",
  );
  const withVsWithout = summaries.find((s) => s.tag === "c3v2-vs-c3v2np");
  const v1VsV2 = summaries.find((s) => s.tag === "c3v1np-vs-c3v2np");

  if (c0VsC3) {
    const delta = c0VsC3.rightTotal - c0VsC3.leftTotal;
    if (delta > 1) {
      lines.push(
        `- **C3-v2-np > C0-v2-np** (+${delta.toFixed(1)}): Multi-lens generation improves over baseline without papers.`,
      );
    } else if (delta < -1) {
      lines.push(
        `- **C0-v2-np > C3-v2-np** (${delta.toFixed(1)}): Baseline outperforms multi-lens without papers.`,
      );
    } else {
      lines.push(
        "- **C0-v2-np ~ C3-v2-np**: Baseline and multi-lens produce comparable quality without papers.",
      );
    }
  }

  if (simpleVsTeams) {
    const delta = simpleVsTeams.rightTotal - simpleVsTeams.leftTotal;
    if (delta > 1) {
      lines.push(
        `- **C3-teams-v2-np > C3-simple-v2-np** (+${delta.toFixed(1)}): Agent-teams debate improves merge quality.`,
      );
    } else if (delta < -1) {
      lines.push(
        `- **C3-simple-v2-np > C3-teams-v2-np** (${delta.toFixed(1)}): Simple merge outperforms agent-teams.`,
      );
    } else {
      lines.push(
        "- **C3-simple-v2-np ~ C3-teams-v2-np**: Both merge strategies produce comparable quality.",
      );
    }
  }

  if (withVsWithout) {
    const delta = withVsWithout.rightTotal - withVsWithout.leftTotal;
    if (delta > 1) {
      lines.push(
        `- **C3-v2-np > C3-v2** (+${delta.toFixed(1)}): No-papers condition outperforms with-papers condition.`,
      );
    } else if (delta < -1) {
      lines.push(
        `- **C3-v2 > C3-v2-np** (${delta.toFixed(1)}): Papers provide measurable benefit to plan quality.`,
      );
    } else {
      lines.push(
        "- **C3-v2 ~ C3-v2-np**: Papers do not significantly affect plan quality.",
      );
    }
  }

  if (v1VsV2) {
    const delta = v1VsV2.rightTotal - v1VsV2.leftTotal;
    if (delta > 1) {
      lines.push(
        `- **C3-v2-np > C3-v1-np** (+${delta.toFixed(1)}): Task-specific lenses + improved config improve over v1 ISO lenses.`,
      );
    } else if (delta < -1) {
      lines.push(
        `- **C3-v1-np > C3-v2-np** (${delta.toFixed(1)}): Original ISO lenses outperform task-specific lenses without papers.`,
      );
    } else {
      lines.push(
        "- **C3-v1-np ~ C3-v2-np**: Task-specific and ISO lenses produce comparable quality without papers.",
      );
    }
  }

  lines.push("");

  return lines.join("\n");
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  await mkdir(JUDGE_DIR, { recursive: true });

  const template = await readFile(JUDGE_TEMPLATE, "utf-8");

  // Build comparison list
  const comparisons: Comparison[] = [
    {
      leftLabel: "C0-v2-np",
      rightLabel: "C3-v2-np",
      leftPath: join(RESULTS_DIR, "c0", "plan-baseline.md"),
      rightPath: join(RESULTS_DIR, "c3", "merged-plan.md"),
      tag: "c0v2np-vs-c3v2np",
    },
    {
      leftLabel: "C3-simple-v2-np",
      rightLabel: "C3-teams-v2-np",
      leftPath: join(RESULTS_DIR, "c3", "merged-plan.md"),
      rightPath: join(RESULTS_DIR, "c3-teams", "merged-plan.md"),
      tag: "c3simple-v2np-vs-c3teams-v2np",
    },
    {
      leftLabel: "C3-v2",
      rightLabel: "C3-v2-np",
      leftPath: join(V2_WITH_PAPERS_DIR, "c3", "merged-plan.md"),
      rightPath: join(RESULTS_DIR, "c3", "merged-plan.md"),
      tag: "c3v2-vs-c3v2np",
    },
    {
      leftLabel: "C3-v1-np",
      rightLabel: "C3-v2-np",
      leftPath: join(V1_NO_PAPERS_DIR, "c3", "merged-plan.md"),
      rightPath: join(RESULTS_DIR, "c3", "merged-plan.md"),
      tag: "c3v1np-vs-c3v2np",
    },
  ];

  const summaries: ComparisonSummary[] = [];

  for (const comp of comparisons) {
    console.log(`\n${"#".repeat(70)}`);
    console.log(`# COMPARISON: ${comp.leftLabel} vs ${comp.rightLabel}`);
    console.log("#".repeat(70));

    const summary = await runComparison(template, comp);
    summaries.push(summary);
  }

  // ── G-Score on C0-v2-np and C3-v2-np ──────────────────────────────────

  console.log(`\n${"#".repeat(70)}`);
  console.log("# G-SCORE ASSESSMENTS");
  console.log("#".repeat(70));

  const gC0 = await runGScoring(
    "C0-v2-np",
    join(RESULTS_DIR, "c0", "plan-baseline.md"),
    "c0-v2-np",
  );

  const gC3 = await runGScoring(
    "C3-v2-np",
    join(RESULTS_DIR, "c3", "merged-plan.md"),
    "c3-v2-np",
  );

  const gResults = [gC0, gC3];

  // ── Final summary ──────────────────────────────────────────────────────

  console.log(`\n${"=".repeat(70)}`);
  console.log("STAR OPUS V2 NO-PAPERS ASSESSMENT: FULL SUMMARY");
  console.log("=".repeat(70));

  console.log(
    `\n  # | Comparison              | Left   | Right  | Delta  | Pref 1      | Pref 2      | Bias?`,
  );
  console.log(
    "  --+-------------------------+--------+--------+--------+-------------+-------------+------",
  );

  for (let i = 0; i < summaries.length; i++) {
    const s = summaries[i];
    const delta = s.rightTotal - s.leftTotal;
    const sign = delta > 0 ? "+" : "";
    const compLabel = `${s.leftLabel} vs ${s.rightLabel}`.padEnd(23);
    const biasFlag = s.positionBias ? "YES" : "no";
    console.log(
      `  ${i + 1} | ${compLabel} | ${s.leftTotal.toFixed(1).padStart(5)}/${MAX_PAIRWISE_SCORE} | ${s.rightTotal.toFixed(1).padStart(5)}/${MAX_PAIRWISE_SCORE} | ${(sign + delta.toFixed(1)).padStart(6)} | ${s.pref1.padEnd(11)} | ${s.pref2.padEnd(11)} | ${biasFlag}`,
    );
  }

  console.log("\n  G-Scores:");
  for (const g of gResults) {
    const r = g.response;
    console.log(
      `  ${g.planLabel}: coherence=${r.coherence.score} consistency=${r.consistency.score} relevance=${r.relevance.score} specificity=${r.specificity.score} total=${r.total}/20`,
    );
  }

  console.log("\n" + "=".repeat(70));

  // Save summary markdown
  const summaryMd = buildSummaryMarkdown(summaries, gResults);
  await writeFile(
    join(JUDGE_DIR, "v2np-assessment-summary.md"),
    summaryMd + "\n",
  );

  // Save raw summary JSON
  await writeFile(
    join(JUDGE_DIR, "v2np-assessment-summary.json"),
    JSON.stringify(
      {
        comparisons: summaries,
        gscoring: gResults.map((g) => ({
          planLabel: g.planLabel,
          response: g.response,
        })),
      },
      null,
      2,
    ) + "\n",
  );

  console.log("\nResults saved to:");
  console.log(`  ${JUDGE_DIR}/`);
  console.log("  - v2np-assessment-summary.md");
  console.log("  - v2np-assessment-summary.json");
  for (const comp of comparisons) {
    console.log(`  - judge-${comp.tag}-run1.json`);
    console.log(`  - judge-${comp.tag}-run2.json`);
  }
  console.log("  - c0-v2-np-gscoring.json");
  console.log("  - c3-v2-np-gscoring.json");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
