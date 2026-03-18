/**
 * Judge assessment for C3-teams (agent-teams merge) vs C3-simple, C3-debate, and C0.
 *
 * Comparisons (each with 2 position-randomized runs):
 *   1. C3-simple vs C3-teams — does agent-teams merge beat single-session merge?
 *   2. C3-debate vs C3-teams — does agent-teams beat subagent-debate?
 *   3. C0 vs C3-teams — does agent-teams merge still beat baseline?
 *
 * Plus G-Score on C3-teams merged plan (4-dimension scoring).
 */

import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ── Paths ──────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(__dirname, "results");
const JUDGE_DIR = join(RESULTS_DIR, "judge");
const TEMPLATE_PATH = join(__dirname, "judge-prompt.md");

// ── Types ──────────────────────────────────────────────────────────────────

interface DimensionScores {
  readonly completeness: number;
  readonly actionability: number;
  readonly consistency: number;
  readonly coverageBreadth: number;
  readonly technicalDepth: number;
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

// ── Helpers ─────────────────────────────────────────────────────────────────

const DIMS = [
  "completeness",
  "actionability",
  "consistency",
  "coverageBreadth",
  "technicalDepth",
] as const;

const MAX_RETRIES = 3;

function buildPrompt(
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
    throw new Error(`No JSON object found in response:\n${text.slice(0, 500)}`);
  }
  return JSON.parse(jsonStr.slice(start, end + 1)) as T;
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

async function runJudge(prompt: string, runLabel: string): Promise<string> {
  console.log(`\n--- Running ${runLabel} ---`);

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const responseText = await runJudgeOnce(prompt);
    if (responseText.length > 0) {
      console.log(`${runLabel} complete (attempt ${attempt}). Response length: ${responseText.length}`);
      return responseText;
    }
    console.log(`${runLabel} attempt ${attempt} returned empty response, retrying...`);
  }

  throw new Error(`${runLabel}: all ${MAX_RETRIES} attempts returned empty response`);
}

function dimTotal(scores: DimensionScores): number {
  return (
    scores.completeness +
    scores.actionability +
    scores.consistency +
    scores.coverageBreadth +
    scores.technicalDepth
  );
}

function avgScores(a: DimensionScores, b: DimensionScores): DimensionScores {
  return {
    completeness: (a.completeness + b.completeness) / 2,
    actionability: (a.actionability + b.actionability) / 2,
    consistency: (a.consistency + b.consistency) / 2,
    coverageBreadth: (a.coverageBreadth + b.coverageBreadth) / 2,
    technicalDepth: (a.technicalDepth + b.technicalDepth) / 2,
  };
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

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

// ── Pairwise Comparison ───────────────────────────────────────────────────

async function runComparison(
  template: string,
  comp: Comparison,
): Promise<ComparisonSummary> {
  const outputPath1 = join(JUDGE_DIR, `judge-${comp.tag}-run1.json`);
  const outputPath2 = join(JUDGE_DIR, `judge-${comp.tag}-run2.json`);

  // Idempotency: reuse existing results if both runs exist
  if (await fileExists(outputPath1) && await fileExists(outputPath2)) {
    console.log(`  ${comp.tag}: reusing existing results`);
    const result1 = JSON.parse(await readFile(outputPath1, "utf-8")) as JudgeResult;
    const result2 = JSON.parse(await readFile(outputPath2, "utf-8")) as JudgeResult;

    const leftRun1 = result1.response.planA;
    const rightRun1 = result1.response.planB;
    const rightRun2 = result2.response.planA;
    const leftRun2 = result2.response.planB;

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

    console.log(`\n${"=".repeat(60)}`);
    console.log(`${comp.leftLabel} vs ${comp.rightLabel}`);
    console.log("=".repeat(60));
    console.log(`  Run 1 preference: ${pref1} | Run 2 preference: ${pref2}`);
    console.log(`  Position bias: ${summary.positionBias ? "DETECTED" : "None"}`);
    console.log(`  ${comp.leftLabel} total: ${summary.leftTotal.toFixed(1)}/25`);
    console.log(`  ${comp.rightLabel} total: ${summary.rightTotal.toFixed(1)}/25`);

    return summary;
  }

  const [leftPlan, rightPlan] = await Promise.all([
    readFile(comp.leftPath, "utf-8"),
    readFile(comp.rightPath, "utf-8"),
  ]);

  // Run 1: left=A, right=B
  const prompt1 = buildPrompt(template, leftPlan, rightPlan);
  const raw1 = await runJudge(
    prompt1,
    `${comp.tag} Run 1 (${comp.leftLabel}=A, ${comp.rightLabel}=B)`,
  );
  const response1 = extractJson<JudgeResponse>(raw1);
  const result1: JudgeResult = {
    run: 1,
    planALabel: comp.leftLabel,
    planBLabel: comp.rightLabel,
    response: response1,
    rawText: raw1,
  };

  // Run 2: right=A, left=B (position swap)
  const prompt2 = buildPrompt(template, rightPlan, leftPlan);
  const raw2 = await runJudge(
    prompt2,
    `${comp.tag} Run 2 (${comp.rightLabel}=A, ${comp.leftLabel}=B)`,
  );
  const response2 = extractJson<JudgeResponse>(raw2);
  const result2: JudgeResult = {
    run: 2,
    planALabel: comp.rightLabel,
    planBLabel: comp.leftLabel,
    response: response2,
    rawText: raw2,
  };

  // Save individual results
  await writeFile(outputPath1, JSON.stringify(result1, null, 2) + "\n");
  await writeFile(outputPath2, JSON.stringify(result2, null, 2) + "\n");

  // Normalize scores: map back to left/right regardless of position
  const leftRun1 = response1.planA; // Run 1: A=left
  const rightRun1 = response1.planB; // Run 1: B=right
  const rightRun2 = response2.planA; // Run 2: A=right
  const leftRun2 = response2.planB; // Run 2: B=left

  const leftAvg = avgScores(leftRun1, leftRun2);
  const rightAvg = avgScores(rightRun1, rightRun2);

  const pref1 = normalizePreference(
    response1.overallPreference,
    true,
    comp.leftLabel,
    comp.rightLabel,
  );
  const pref2 = normalizePreference(
    response2.overallPreference,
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
  console.log(`  ${comp.leftLabel} total: ${summary.leftTotal.toFixed(1)}/25`);
  console.log(
    `  ${comp.rightLabel} total: ${summary.rightTotal.toFixed(1)}/25`,
  );

  return summary;
}

// ── G-Score Assessment ──────────────────────────────────────────────────────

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
  const outputPath = join(JUDGE_DIR, `${fileLabel}-geval.json`);

  // Idempotency: reuse existing result if available
  if (await fileExists(outputPath)) {
    console.log(`  G-Score ${planLabel}: reusing existing ${outputPath}`);
    const existing = JSON.parse(await readFile(outputPath, "utf-8")) as GResult;
    console.log(`  G-Score ${planLabel}: coherence=${existing.response.coherence.score} consistency=${existing.response.consistency.score} relevance=${existing.response.relevance.score} specificity=${existing.response.specificity.score} total=${existing.response.total}`);
    return existing;
  }

  const plan = await readFile(planPath, "utf-8");
  const prompt = buildGScoringPrompt(plan);

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const rawText = await runJudge(prompt, `G-Score ${planLabel}`);
    try {
      const response = extractJson<GResponse>(rawText);

      const result: GResult = {
        planLabel,
        response,
        rawText,
      };

      await writeFile(
        outputPath,
        JSON.stringify(result, null, 2) + "\n",
      );

      console.log(`  G-Score ${planLabel}: coherence=${response.coherence.score} consistency=${response.consistency.score} relevance=${response.relevance.score} specificity=${response.specificity.score} total=${response.total}`);
      return result;
    } catch (err) {
      console.log(`  G-Score ${planLabel}: attempt ${attempt} failed to parse JSON, retrying...`);
      if (attempt === MAX_RETRIES) throw err;
    }
  }

  throw new Error(`G-Score ${planLabel}: all retries exhausted`);
}

// ── Summary formatting ──────────────────────────────────────────────────────

function buildSummaryMarkdown(
  summaries: readonly ComparisonSummary[],
  gResult: GResult,
): string {
  const lines: string[] = [];

  lines.push("# DayTrader: C3-teams (agent-teams) Assessment");
  lines.push("");
  lines.push("Agent-teams merge re-uses the same 4 ISO lens variants as C3-simple,");
  lines.push("but merges them using TeamCreate/SendMessage advocate agents instead of");
  lines.push("a single-session merge (simple) or subagent-debate.");
  lines.push("");
  lines.push("Model: claude-sonnet-4-20250514");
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
      `| ${i + 1} | ${s.leftLabel} vs ${s.rightLabel} | ${s.leftTotal.toFixed(1)}/25 | ${s.rightTotal.toFixed(1)}/25 | ${sign}${delta.toFixed(1)} | ${s.pref1} | ${s.pref2} | ${biasFlag} |`,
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

    for (const dim of DIMS) {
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
  lines.push("## G-Score Per-Dimension Scoring (C3-teams)");
  lines.push("");
  lines.push("| Dimension | Score | Justification |");
  lines.push("|-----------|-------|---------------|");
  for (const dim of ["coherence", "consistency", "relevance", "specificity"] as const) {
    const d = gResult.response[dim];
    lines.push(`| ${dim} | ${d.score}/5 | ${d.justification} |`);
  }
  lines.push(`| **Total** | **${gResult.response.total}/20** | |`);
  lines.push("");

  // Interpretation
  lines.push("## Interpretation");
  lines.push("");

  const simpleComp = summaries.find((s) => s.tag === "c3-simple-vs-c3-teams");
  const debateComp = summaries.find((s) => s.tag === "c3-debate-vs-c3-teams");
  const baselineComp = summaries.find((s) => s.tag === "c0-vs-c3-teams");

  if (simpleComp) {
    const delta = simpleComp.rightTotal - simpleComp.leftTotal;
    if (delta > 1) {
      lines.push("- **C3-teams > C3-simple**: Agent-teams merge improves over single-session merge.");
      lines.push("  The TeamCreate/SendMessage architecture produces better integrated plans.");
    } else if (delta < -1) {
      lines.push("- **C3-teams < C3-simple**: Agent-teams overhead hurts merge quality.");
      lines.push("  Single-session merge is more effective than the teams-based approach.");
    } else {
      lines.push("- **C3-teams ~ C3-simple**: The merge strategy doesn't matter much;");
      lines.push("  input diversity (the ISO lens variants) is what drives quality.");
    }
  }

  if (debateComp) {
    const delta = debateComp.rightTotal - debateComp.leftTotal;
    if (delta > 1) {
      lines.push("- **C3-teams > C3-debate**: Agent-teams outperforms subagent-debate.");
      lines.push("  The structured team approach with SendMessage is more effective than debate subagents.");
    } else if (delta < -1) {
      lines.push("- **C3-teams < C3-debate**: Subagent-debate outperforms agent-teams.");
      lines.push("  The debate format is more effective than the team-based approach.");
    } else {
      lines.push("- **C3-teams ~ C3-debate**: Both multi-agent strategies perform similarly;");
      lines.push("  the specific agent architecture doesn't drive significant quality differences.");
    }
  }

  if (baselineComp) {
    const delta = baselineComp.rightTotal - baselineComp.leftTotal;
    if (delta > 1) {
      lines.push("- **C3-teams > C0**: Agent-teams merge still beats the single-plan baseline.");
    } else {
      lines.push("- **C3-teams ~ C0 or worse**: Agent-teams merge does not improve over baseline.");
    }
  }

  lines.push("");

  return lines.join("\n");
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  await mkdir(JUDGE_DIR, { recursive: true });

  const template = await readFile(TEMPLATE_PATH, "utf-8");

  const comparisons: readonly Comparison[] = [
    {
      leftLabel: "C3-simple",
      rightLabel: "C3-teams",
      leftPath: join(RESULTS_DIR, "c3", "merged-plan.md"),
      rightPath: join(RESULTS_DIR, "c3-teams", "merged-plan.md"),
      tag: "c3-simple-vs-c3-teams",
    },
    {
      leftLabel: "C3-debate",
      rightLabel: "C3-teams",
      leftPath: join(RESULTS_DIR, "c3-debate", "merged-plan.md"),
      rightPath: join(RESULTS_DIR, "c3-teams", "merged-plan.md"),
      tag: "c3-debate-vs-c3-teams",
    },
    {
      leftLabel: "C0",
      rightLabel: "C3-teams",
      leftPath: join(RESULTS_DIR, "c0", "plan-baseline.md"),
      rightPath: join(RESULTS_DIR, "c3-teams", "merged-plan.md"),
      tag: "c0-vs-c3-teams",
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

  // ── G-Score on C3-teams ───────────────────────────────────────────────

  console.log(`\n${"#".repeat(70)}`);
  console.log("# G-SCORE: C3-teams");
  console.log("#".repeat(70));

  const gResult = await runGScoring(
    "C3-teams",
    join(RESULTS_DIR, "c3-teams", "merged-plan.md"),
    "c3-teams",
  );

  // ── Final summary ─────────────────────────────────────────────────────────

  console.log(`\n${"=".repeat(70)}`);
  console.log("AGENT-TEAMS MERGE ASSESSMENT: FULL SUMMARY");
  console.log("=".repeat(70));

  console.log(
    "\n  # | Comparison              | Left   | Right  | Delta  | Pref 1      | Pref 2      | Bias?",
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
      `  ${i + 1} | ${compLabel} | ${s.leftTotal.toFixed(1).padStart(5)}/25 | ${s.rightTotal.toFixed(1).padStart(5)}/25 | ${(sign + delta.toFixed(1)).padStart(6)} | ${s.pref1.padEnd(11)} | ${s.pref2.padEnd(11)} | ${biasFlag}`,
    );
  }

  console.log(
    `\n  G-Score C3-teams: coherence=${gResult.response.coherence.score} consistency=${gResult.response.consistency.score} relevance=${gResult.response.relevance.score} specificity=${gResult.response.specificity.score} total=${gResult.response.total}/20`,
  );

  console.log("\n" + "=".repeat(70));

  // Save summary markdown
  const summaryMd = buildSummaryMarkdown(summaries, gResult);
  await writeFile(join(JUDGE_DIR, "teams-assessment-summary.md"), summaryMd + "\n");

  // Save raw summary JSON
  await writeFile(
    join(JUDGE_DIR, "teams-assessment-summary.json"),
    JSON.stringify({ comparisons: summaries, gscoring: gResult.response }, null, 2) + "\n",
  );

  console.log("\nResults saved to:");
  console.log(`  ${JUDGE_DIR}/`);
  console.log(`  - teams-assessment-summary.md`);
  console.log(`  - teams-assessment-summary.json`);
  for (const comp of comparisons) {
    console.log(`  - judge-${comp.tag}-run1.json`);
    console.log(`  - judge-${comp.tag}-run2.json`);
  }
  console.log(`  - c3-teams-geval.json`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
