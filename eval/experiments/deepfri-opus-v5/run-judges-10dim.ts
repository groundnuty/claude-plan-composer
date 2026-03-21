/**
 * Judge assessment for DeepFRI opus v5 — 10-dimension prompt.
 *
 * Three comparisons (2 position-randomized runs each):
 *   1. C0-v5 vs C3-v5
 *   2. C3-v5-default vs C3-v4-taskspec
 *   3. C3-simple vs C3-teams
 *
 * Judge model: claude-sonnet-4-20250514
 */

import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const JUDGE_DIR = join(__dirname, "results", "judge-10dim");
const JUDGE_TEMPLATE = join(__dirname, "judge-prompt-10dim.md");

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

const MAX_PAIRWISE_SCORE = PAIRWISE_DIMS.length * 5;
const MAX_RETRIES = 3;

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

async function runJudge(prompt: string, runLabel: string): Promise<string> {
  console.log(`\n--- Running ${runLabel} ---`);
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const responseText = await runJudgeOnce(prompt);
    if (responseText.length > 0) {
      // Validate all 10 dimensions present
      try {
        const parsed = extractJson<JudgeResponse>(responseText);
        const dims = Object.keys(parsed.planA);
        if (dims.length < 10) {
          console.log(
            `${runLabel} attempt ${attempt}: only ${dims.length} dimensions, retrying...`,
          );
          continue;
        }
      } catch {
        console.log(
          `${runLabel} attempt ${attempt}: failed to parse JSON, retrying...`,
        );
        continue;
      }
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
    `${runLabel}: all ${MAX_RETRIES} attempts failed to produce valid 10-dim response`,
  );
}

function dimTotal(scores: DimensionScores): number {
  return PAIRWISE_DIMS.reduce((sum, dim) => sum + (scores[dim] ?? 0), 0);
}

function avgScores(a: DimensionScores, b: DimensionScores): DimensionScores {
  const result: Record<string, number> = {};
  for (const dim of PAIRWISE_DIMS) {
    result[dim] = ((a[dim] ?? 0) + (b[dim] ?? 0)) / 2;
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

interface Comparison {
  readonly tag: string;
  readonly leftLabel: string;
  readonly rightLabel: string;
  readonly leftPath: string;
  readonly rightPath: string;
}

async function runComparison(
  template: string,
  comp: Comparison,
): Promise<void> {
  const { tag, leftLabel, rightLabel, leftPath, rightPath } = comp;
  const run1Path = join(JUDGE_DIR, `judge-${tag}-run1.json`);
  const run2Path = join(JUDGE_DIR, `judge-${tag}-run2.json`);

  let result1: JudgeResult;
  let result2: JudgeResult;

  if ((await fileExists(run1Path)) && (await fileExists(run2Path))) {
    console.log(`Reusing existing results for ${tag}`);
    result1 = JSON.parse(await readFile(run1Path, "utf-8")) as JudgeResult;
    result2 = JSON.parse(await readFile(run2Path, "utf-8")) as JudgeResult;
  } else {
    const [leftPlan, rightPlan] = await Promise.all([
      readFile(leftPath, "utf-8"),
      readFile(rightPath, "utf-8"),
    ]);

    const prompt1 = buildPairwisePrompt(template, leftPlan, rightPlan);
    const raw1 = await runJudge(
      prompt1,
      `${tag} Run 1 (${leftLabel}=A, ${rightLabel}=B)`,
    );
    const response1 = extractJson<JudgeResponse>(raw1);
    result1 = {
      run: 1,
      planALabel: leftLabel,
      planBLabel: rightLabel,
      response: response1,
      rawText: raw1,
    };
    await writeFile(run1Path, JSON.stringify(result1, null, 2) + "\n");

    const prompt2 = buildPairwisePrompt(template, rightPlan, leftPlan);
    const raw2 = await runJudge(
      prompt2,
      `${tag} Run 2 (${rightLabel}=A, ${leftLabel}=B)`,
    );
    const response2 = extractJson<JudgeResponse>(raw2);
    result2 = {
      run: 2,
      planALabel: rightLabel,
      planBLabel: leftLabel,
      response: response2,
      rawText: raw2,
    };
    await writeFile(run2Path, JSON.stringify(result2, null, 2) + "\n");
  }

  const leftRun1 = result1.response.planA;
  const rightRun1 = result1.response.planB;
  const rightRun2 = result2.response.planA;
  const leftRun2 = result2.response.planB;

  const leftAvg = avgScores(leftRun1, leftRun2);
  const rightAvg = avgScores(rightRun1, rightRun2);

  const pref1 = normalizePreference(
    result1.response.overallPreference,
    true,
    leftLabel,
    rightLabel,
  );
  const pref2 = normalizePreference(
    result2.response.overallPreference,
    false,
    leftLabel,
    rightLabel,
  );

  console.log(`\n${"=".repeat(60)}`);
  console.log(`${leftLabel} vs ${rightLabel}`);
  console.log("=".repeat(60));
  console.log(`  Run 1 preference: ${pref1} | Run 2 preference: ${pref2}`);
  console.log(`  Position bias: ${pref1 !== pref2 ? "DETECTED" : "None"}`);
  console.log(
    `  ${leftLabel} total: ${dimTotal(leftAvg).toFixed(1)}/${MAX_PAIRWISE_SCORE}`,
  );
  console.log(
    `  ${rightLabel} total: ${dimTotal(rightAvg).toFixed(1)}/${MAX_PAIRWISE_SCORE}`,
  );

  console.log(`\n  Dimension breakdown:`);
  for (const dim of PAIRWISE_DIMS) {
    const lVal = leftAvg[dim];
    const rVal = rightAvg[dim];
    const d = rVal - lVal;
    const sign = d > 0 ? "+" : "";
    console.log(
      `    ${dim.padEnd(20)} ${leftLabel}: ${lVal.toFixed(1)}  ${rightLabel}: ${rVal.toFixed(1)}  delta: ${sign}${d.toFixed(1)}`,
    );
  }
}

async function main(): Promise<void> {
  await mkdir(JUDGE_DIR, { recursive: true });

  const template = await readFile(JUDGE_TEMPLATE, "utf-8");

  const comparisons: readonly Comparison[] = [
    {
      tag: "c0-vs-c3",
      leftLabel: "C0-v5",
      rightLabel: "C3-v5",
      leftPath: join(__dirname, "results", "c0", "plan-baseline.md"),
      rightPath: join(__dirname, "results", "c3", "merged-plan.md"),
    },
    {
      tag: "c3-v5-vs-c3-v4",
      leftLabel: "C3-v5-default",
      rightLabel: "C3-v4-taskspec",
      leftPath: join(__dirname, "results", "c3", "merged-plan.md"),
      rightPath: join(
        __dirname,
        "..",
        "deepfri-opus-v4",
        "results",
        "c3",
        "merged-plan.md",
      ),
    },
    {
      tag: "c3-simple-vs-c3-teams",
      leftLabel: "C3-simple",
      rightLabel: "C3-teams",
      leftPath: join(__dirname, "results", "c3", "merged-plan.md"),
      rightPath: join(__dirname, "results", "c3-teams", "merged-plan.md"),
    },
  ];

  for (const comp of comparisons) {
    await runComparison(template, comp);
  }

  console.log(`\nAll results saved to ${JUDGE_DIR}/`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
