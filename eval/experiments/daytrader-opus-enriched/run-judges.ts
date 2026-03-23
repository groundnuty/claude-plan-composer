/**
 * DayTrader enriched — 10-dim judges with position-randomized pairs.
 *
 * Comparisons:
 * 1. C0-enriched vs C3-enriched
 * 2. C3-default (from v2) vs C3-enriched (KEY comparison)
 *
 * Judges: Claude Sonnet 4.6, Claude Opus (2 runs each)
 *
 * Usage: devbox run -- npx tsx eval/experiments/daytrader-opus-enriched/run-judges.ts
 */

import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { geminiJudge, loadEnvFile } from "../../../src/evaluate/gemini-judge.js";
import { gptJudge } from "../../../src/evaluate/gpt-judge.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

interface DimensionScores {
  readonly [key: string]: number;
}

interface JudgeResponse {
  readonly planA: DimensionScores;
  readonly planB: DimensionScores;
  readonly overallPreference: "A" | "B" | "tie";
  readonly reasoning: string;
}

interface JudgeResult {
  readonly run: number;
  readonly family: string;
  readonly planALabel: string;
  readonly planBLabel: string;
  readonly response: JudgeResponse;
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

const MAX_PAIRWISE_SCORE = PAIRWISE_DIMS.length * 10; // 100
const MAX_RETRIES = 3;

function buildPrompt(template: string, planA: string, planB: string): string {
  return template.replace("{PLAN_A}", planA).replace("{PLAN_B}", planB);
}

function extractJson<T>(text: string): T {
  const codeBlockMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const jsonStr = codeBlockMatch ? codeBlockMatch[1].trim() : text.trim();
  const start = jsonStr.indexOf("{");
  const end = jsonStr.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error(`No JSON object found:\n${text.slice(0, 500)}`);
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

function dimTotal(scores: DimensionScores): number {
  return PAIRWISE_DIMS.reduce((sum, dim) => sum + (scores[dim] ?? 0), 0);
}

function avgScores(a: DimensionScores, b: DimensionScores): DimensionScores {
  const result: Record<string, number> = {};
  for (const dim of PAIRWISE_DIMS) {
    result[dim] = ((a[dim] ?? 0) + (b[dim] ?? 0)) / 2;
  }
  return result;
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

// -- Claude judge --

async function runClaudeOnce(prompt: string, model: string): Promise<string> {
  let responseText = "";
  for await (const msg of query({
    prompt,
    options: {
      model,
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
      if (textBlocks) responseText += textBlocks;
    }
  }
  return responseText;
}

async function claudeJudge(
  planA: string,
  planB: string,
  template: string,
  label: string,
  model: string,
): Promise<JudgeResponse> {
  const prompt = buildPrompt(template, planA, planB);
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    console.log(`  [claude/${model}] ${label} attempt ${attempt}...`);
    const raw = await runClaudeOnce(prompt, model);
    if (raw.length === 0) continue;
    try {
      const parsed = extractJson<JudgeResponse>(raw);
      if (Object.keys(parsed.planA).length >= 10) {
        console.log(`  [claude/${model}] ${label} done.`);
        return parsed;
      }
      console.log(
        `  [claude/${model}] Only ${Object.keys(parsed.planA).length} dims, retrying...`,
      );
    } catch {
      console.log(`  [claude/${model}] JSON parse failed, retrying...`);
    }
  }
  throw new Error(`Claude/${model} ${label}: all ${MAX_RETRIES} attempts failed`);
}

// -- Types --

type JudgeFn = (
  planA: string,
  planB: string,
  template: string,
  label: string,
) => Promise<JudgeResponse>;

interface Family {
  readonly name: string;
  readonly judge: JudgeFn;
  readonly available: boolean;
}

interface Comparison {
  readonly tag: string;
  readonly leftLabel: string;
  readonly rightLabel: string;
  readonly leftPath: string;
  readonly rightPath: string;
}

interface FamilyCompResult {
  readonly family: string;
  readonly leftTotal: number;
  readonly rightTotal: number;
  readonly pref1: string;
  readonly pref2: string;
  readonly positionBias: boolean;
  readonly leftAvg: DimensionScores;
  readonly rightAvg: DimensionScores;
}

// -- Run a single comparison for a single family --

async function runFamilyComparison(
  family: Family,
  template: string,
  familyDir: string,
  comp: Comparison,
  leftPlan: string,
  rightPlan: string,
): Promise<FamilyCompResult> {
  const { tag, leftLabel, rightLabel } = comp;
  const run1Path = join(familyDir, `judge-${tag}-run1.json`);
  const run2Path = join(familyDir, `judge-${tag}-run2.json`);

  let result1: JudgeResult;
  let result2: JudgeResult;

  if ((await fileExists(run1Path)) && (await fileExists(run2Path))) {
    console.log(`  [${family.name}] Reusing ${tag}`);
    result1 = JSON.parse(await readFile(run1Path, "utf-8")) as JudgeResult;
    result2 = JSON.parse(await readFile(run2Path, "utf-8")) as JudgeResult;
  } else {
    const resp1 = await family.judge(
      leftPlan,
      rightPlan,
      template,
      `${tag} Run1 (${leftLabel}=A)`,
    );
    result1 = {
      run: 1,
      family: family.name,
      planALabel: leftLabel,
      planBLabel: rightLabel,
      response: resp1,
    };
    await writeFile(run1Path, JSON.stringify(result1, null, 2) + "\n");

    const resp2 = await family.judge(
      rightPlan,
      leftPlan,
      template,
      `${tag} Run2 (${rightLabel}=A)`,
    );
    result2 = {
      run: 2,
      family: family.name,
      planALabel: rightLabel,
      planBLabel: leftLabel,
      response: resp2,
    };
    await writeFile(run2Path, JSON.stringify(result2, null, 2) + "\n");
  }

  const leftAvg = avgScores(result1.response.planA, result2.response.planB);
  const rightAvg = avgScores(result1.response.planB, result2.response.planA);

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

  return {
    family: family.name,
    leftTotal: dimTotal(leftAvg),
    rightTotal: dimTotal(rightAvg),
    pref1,
    pref2,
    positionBias: pref1 !== pref2,
    leftAvg,
    rightAvg,
  };
}

// -- Main --

async function main(): Promise<void> {
  loadEnvFile();

  const families: readonly Family[] = [
    {
      name: "sonnet",
      judge: (a, b, t, l) => claudeJudge(a, b, t, l, "claude-sonnet-4-20250514"),
      available: true,
    },
    {
      name: "opus",
      judge: (a, b, t, l) => claudeJudge(a, b, t, l, "claude-opus-4-6"),
      available: true,
    },
  ];

  const template = await readFile(
    join(__dirname, "judge-prompt-10scale.md"),
    "utf-8",
  );

  const comparisons: readonly Comparison[] = [
    {
      tag: "c0-vs-c3-enriched",
      leftLabel: "C0-enriched",
      rightLabel: "C3-enriched",
      leftPath: join(__dirname, "c0", "plan-baseline.md"),
      rightPath: join(__dirname, "c3", "merged-plan.md"),
    },
    {
      tag: "c3-default-vs-c3-enriched",
      leftLabel: "C3-default",
      rightLabel: "C3-enriched",
      leftPath: join(__dirname, "..", "daytrader-opus-v2", "c3", "merged-plan.md"),
      rightPath: join(__dirname, "c3", "merged-plan.md"),
    },
  ];

  const resultsBase = join(__dirname, "results", "judge");

  const allResults = new Map<string, FamilyCompResult[]>();

  for (const comp of comparisons) {
    console.log(`\n--- ${comp.leftLabel} vs ${comp.rightLabel} ---`);

    const [leftPlan, rightPlan] = await Promise.all([
      readFile(comp.leftPath, "utf-8"),
      readFile(comp.rightPath, "utf-8"),
    ]);

    const compResults: FamilyCompResult[] = [];

    for (const family of families) {
      const familyDir = join(resultsBase, family.name);
      await mkdir(familyDir, { recursive: true });

      try {
        const result = await runFamilyComparison(
          family,
          template,
          familyDir,
          comp,
          leftPlan,
          rightPlan,
        );
        compResults.push(result);

        const delta = result.rightTotal - result.leftTotal;
        console.log(
          `  [${family.name}] ${comp.leftLabel}: ${result.leftTotal.toFixed(1)} | ${comp.rightLabel}: ${result.rightTotal.toFixed(1)} | delta: ${delta > 0 ? "+" : ""}${delta.toFixed(1)} | bias: ${result.positionBias ? "YES" : "no"}`,
        );
      } catch (err) {
        console.error(`  [${family.name}] FAILED: ${String(err)}`);
      }
    }

    allResults.set(comp.tag, compResults);
  }

  // Write summary
  let md = "# DayTrader Enriched Lenses — Judge Results (1-10 Scale)\n\n";
  md += `Families: ${families.map((f) => f.name).join(", ")}\n`;
  md += `Scale: 1-10 per dimension (max ${MAX_PAIRWISE_SCORE}/100)\n\n`;

  for (const comp of comparisons) {
    const results = allResults.get(comp.tag) ?? [];
    md += `## ${comp.leftLabel} vs ${comp.rightLabel}\n\n`;
    md += `| Family | ${comp.leftLabel} | ${comp.rightLabel} | Delta | Bias | Pref1 | Pref2 |\n`;
    md += `|--------|------|-------|-------|------|-------|-------|\n`;
    for (const r of results) {
      const delta = r.rightTotal - r.leftTotal;
      md += `| ${r.family} | ${r.leftTotal.toFixed(1)} | ${r.rightTotal.toFixed(1)} | ${delta > 0 ? "+" : ""}${delta.toFixed(1)} | ${r.positionBias ? "YES" : "no"} | ${r.pref1} | ${r.pref2} |\n`;
    }
    md += "\n";

    // Per-dimension breakdown
    for (const r of results) {
      md += `### ${r.family} dimension breakdown\n`;
      for (const dim of PAIRWISE_DIMS) {
        const lVal = r.leftAvg[dim] ?? 0;
        const rVal = r.rightAvg[dim] ?? 0;
        const d = rVal - lVal;
        md += `- ${dim}: ${lVal.toFixed(1)} vs ${rVal.toFixed(1)} (${d > 0 ? "+" : ""}${d.toFixed(1)})\n`;
      }
      md += "\n";
    }
  }

  await writeFile(join(resultsBase, "summary.md"), md);
  console.log("\nSummary saved to results/judge/summary.md");
  console.log(md);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
