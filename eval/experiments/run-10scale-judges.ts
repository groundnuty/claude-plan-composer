/**
 * Judge assessment with 1-10 scale for both STAR v3 and DeepFRI v5.
 * Runs 3 judge families: Claude (Sonnet), Gemini, GPT-4o.
 *
 * STAR v3: 2 comparisons (4 runs per family)
 * DeepFRI v5: 3 comparisons (6 runs per family)
 *
 * Each comparison: 2 position-randomized runs per family.
 * Results saved in per-family subdirectories.
 */

import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { geminiJudge, loadEnvFile } from "../../src/evaluate/gemini-judge.js";
import { gptJudge } from "../../src/evaluate/gpt-judge.js";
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
  readonly rawText?: string;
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

// ── Claude judge ──────────────────────────────────────────────────────────

async function runClaudeOnce(prompt: string): Promise<string> {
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
): Promise<JudgeResponse> {
  const prompt = buildPrompt(template, planA, planB);
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    console.log(`  [claude] ${label} attempt ${attempt}...`);
    const raw = await runClaudeOnce(prompt);
    if (raw.length === 0) continue;
    try {
      const parsed = extractJson<JudgeResponse>(raw);
      if (Object.keys(parsed.planA).length >= 10) {
        console.log(`  [claude] ${label} done.`);
        return parsed;
      }
      console.log(
        `  [claude] Only ${Object.keys(parsed.planA).length} dims, retrying...`,
      );
    } catch {
      console.log(`  [claude] JSON parse failed, retrying...`);
    }
  }
  throw new Error(`Claude ${label}: all ${MAX_RETRIES} attempts failed`);
}

// ── Gemini judge wrapper ──────────────────────────────────────────────────

async function geminiJudgeWrap(
  planA: string,
  planB: string,
  template: string,
  label: string,
): Promise<JudgeResponse> {
  console.log(`  [gemini] ${label}...`);
  const result = await geminiJudge(planA, planB, template);
  console.log(`  [gemini] ${label} done.`);
  return {
    planA: result.planA as unknown as DimensionScores,
    planB: result.planB as unknown as DimensionScores,
    overallPreference: result.overallPreference,
    reasoning: result.reasoning,
  };
}

// ── GPT judge wrapper ─────────────────────────────────────────────────────

async function gptJudgeWrap(
  planA: string,
  planB: string,
  template: string,
  label: string,
): Promise<JudgeResponse> {
  console.log(`  [gpt] ${label}...`);
  const result = await gptJudge(planA, planB, template);
  console.log(`  [gpt] ${label} done.`);
  return {
    planA: result.planA as unknown as DimensionScores,
    planB: result.planB as unknown as DimensionScores,
    overallPreference: result.overallPreference,
    reasoning: result.reasoning,
  };
}

// ── Types ─────────────────────────────────────────────────────────────────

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

// ── Run a single comparison for a single family ───────────────────────────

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

// ── Main ──────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  loadEnvFile();

  const hasGemini = Boolean(
    process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY,
  );
  const hasGpt = Boolean(process.env.OPENAI_API_KEY);

  const families: readonly Family[] = [
    { name: "claude", judge: claudeJudge, available: true },
    { name: "gemini", judge: geminiJudgeWrap, available: hasGemini },
    { name: "gpt", judge: gptJudgeWrap, available: hasGpt },
  ];

  if (!hasGemini) console.warn("⚠ GEMINI_API_KEY not set — skipping Gemini");
  if (!hasGpt) console.warn("⚠ OPENAI_API_KEY not set — skipping GPT");

  const activeFamilies = families.filter((f) => f.available);

  interface TaskConfig {
    readonly name: string;
    readonly baseDir: string;
    readonly templatePath: string;
    readonly comparisons: readonly Comparison[];
  }

  const tasks: readonly TaskConfig[] = [
    {
      name: "STAR v3",
      baseDir: join(__dirname, "star-pipeline-opus-v3", "results", "judge-10scale"),
      templatePath: join(__dirname, "star-pipeline-opus-v3", "judge-prompt-10scale.md"),
      comparisons: [
        {
          tag: "c0-vs-c3",
          leftLabel: "C0",
          rightLabel: "C3-simple",
          leftPath: join(__dirname, "star-pipeline-opus-v3", "c0", "plan-baseline.md"),
          rightPath: join(__dirname, "star-pipeline-opus-v3", "c3", "merged-plan.md"),
        },
        {
          tag: "c3-simple-vs-c3-teams",
          leftLabel: "C3-simple",
          rightLabel: "C3-teams",
          leftPath: join(__dirname, "star-pipeline-opus-v3", "c3", "merged-plan.md"),
          rightPath: join(__dirname, "star-pipeline-opus-v3", "c3-teams", "merged-plan.md"),
        },
      ],
    },
    {
      name: "DeepFRI v5",
      baseDir: join(__dirname, "deepfri-opus-v5", "results", "judge-10scale"),
      templatePath: join(__dirname, "deepfri-opus-v5", "judge-prompt-10scale.md"),
      comparisons: [
        {
          tag: "c0-vs-c3",
          leftLabel: "C0",
          rightLabel: "C3-simple",
          leftPath: join(__dirname, "deepfri-opus-v5", "results", "c0", "plan-baseline.md"),
          rightPath: join(__dirname, "deepfri-opus-v5", "results", "c3", "merged-plan.md"),
        },
        {
          tag: "c3-simple-vs-c3-teams",
          leftLabel: "C3-simple",
          rightLabel: "C3-teams",
          leftPath: join(__dirname, "deepfri-opus-v5", "results", "c3", "merged-plan.md"),
          rightPath: join(__dirname, "deepfri-opus-v5", "results", "c3-teams", "merged-plan.md"),
        },
        {
          tag: "c3-v5-vs-c3-v4",
          leftLabel: "C3-v5-default",
          rightLabel: "C3-v4-taskspec",
          leftPath: join(__dirname, "deepfri-opus-v5", "results", "c3", "merged-plan.md"),
          rightPath: join(__dirname, "deepfri-opus-v4", "results", "c3", "merged-plan.md"),
        },
      ],
    },
  ];

  // Collect all results for summary
  const allResults: Map<string, Map<string, FamilyCompResult[]>> = new Map();

  for (const task of tasks) {
    console.log(`\n${"=".repeat(60)}`);
    console.log(`  ${task.name} (1-10 scale, multi-family)`);
    console.log("=".repeat(60));

    const template = await readFile(task.templatePath, "utf-8");
    const taskResults = new Map<string, FamilyCompResult[]>();

    for (const comp of task.comparisons) {
      console.log(`\n--- ${comp.leftLabel} vs ${comp.rightLabel} ---`);

      const [leftPlan, rightPlan] = await Promise.all([
        readFile(comp.leftPath, "utf-8"),
        readFile(comp.rightPath, "utf-8"),
      ]);

      const compResults: FamilyCompResult[] = [];

      for (const family of activeFamilies) {
        const familyDir = join(task.baseDir, family.name);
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

          console.log(
            `  [${family.name}] ${comp.leftLabel}: ${result.leftTotal.toFixed(1)} | ${comp.rightLabel}: ${result.rightTotal.toFixed(1)} | delta: ${(result.rightTotal - result.leftTotal) > 0 ? "+" : ""}${(result.rightTotal - result.leftTotal).toFixed(1)} | bias: ${result.positionBias ? "YES" : "no"}`,
          );
        } catch (err) {
          console.error(`  [${family.name}] FAILED: ${String(err)}`);
        }
      }

      taskResults.set(comp.tag, compResults);
    }

    allResults.set(task.name, taskResults);

    // Write per-task summary
    let md = `# ${task.name} Judge Results — 1-10 Scale (Multi-Family)\n\n`;
    md += `Families: ${activeFamilies.map((f) => f.name).join(", ")}\n`;
    md += `Scale: 1-10 per dimension (max ${MAX_PAIRWISE_SCORE}/100)\n\n`;

    for (const comp of task.comparisons) {
      const results = taskResults.get(comp.tag) ?? [];
      md += `## ${comp.leftLabel} vs ${comp.rightLabel}\n\n`;
      md += `| Family | ${comp.leftLabel} | ${comp.rightLabel} | Delta | Bias | Pref1 | Pref2 |\n`;
      md += `|--------|------|-------|-------|------|-------|-------|\n`;
      for (const r of results) {
        const delta = r.rightTotal - r.leftTotal;
        md += `| ${r.family} | ${r.leftTotal.toFixed(1)} | ${r.rightTotal.toFixed(1)} | ${delta > 0 ? "+" : ""}${delta.toFixed(1)} | ${r.positionBias ? "YES" : "no"} | ${r.pref1} | ${r.pref2} |\n`;
      }
      md += "\n";

      // Per-dimension breakdown for each family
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

    await writeFile(join(task.baseDir, "summary.md"), md);
  }

  console.log("\n\nAll results saved.");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
