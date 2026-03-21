/**
 * Judge assessment with stronger reasoning models: Opus 4.6 + GPT-o3.
 * 1-10 scale, same comparisons as #282.
 *
 * STAR v3: 2 comparisons × 2 runs × 2 models = 8 runs
 * DeepFRI v5: 2 comparisons × 2 runs × 2 models = 8 runs
 */

import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { gptJudge } from "../../src/evaluate/gpt-judge.js";
import { loadEnvFile } from "../../src/evaluate/gemini-judge.js";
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

const MAX_RETRIES = 3;

function buildPrompt(template: string, planA: string, planB: string): string {
  return template.replace("{PLAN_A}", planA).replace("{PLAN_B}", planB);
}

function extractJson<T>(text: string): T {
  const m = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const s = m ? m[1].trim() : text.trim();
  const i = s.indexOf("{");
  const j = s.lastIndexOf("}");
  if (i === -1 || j === -1) throw new Error(`No JSON found:\n${text.slice(0, 500)}`);
  return JSON.parse(s.slice(i, j + 1)) as T;
}

async function fileExists(p: string): Promise<boolean> {
  try { await access(p); return true; } catch { return false; }
}

function dimTotal(scores: DimensionScores): number {
  return PAIRWISE_DIMS.reduce((sum, d) => sum + (scores[d] ?? 0), 0);
}

function avgScores(a: DimensionScores, b: DimensionScores): DimensionScores {
  const r: Record<string, number> = {};
  for (const d of PAIRWISE_DIMS) r[d] = ((a[d] ?? 0) + (b[d] ?? 0)) / 2;
  return r;
}

function normPref(
  raw: "A" | "B" | "tie", aIsLeft: boolean, left: string, right: string,
): string {
  if (raw === "tie") return "tie";
  if (aIsLeft) return raw === "A" ? left : right;
  return raw === "A" ? right : left;
}

// ── Opus judge via Agent SDK ──────────────────────────────────────────────

async function opusJudgeOnce(prompt: string): Promise<string> {
  let text = "";
  for await (const msg of query({
    prompt,
    options: {
      model: "claude-opus-4-6",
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
    if (msg.type === "assistant" && "message" in msg && (msg as any).message?.content) {
      const blocks: string = (msg as any).message.content
        .filter((b: any) => b.type === "text")
        .map((b: any) => b.text as string)
        .join("\n");
      if (blocks) text += blocks;
    }
  }
  return text;
}

async function opusJudge(
  planA: string, planB: string, template: string, label: string,
): Promise<JudgeResponse> {
  const prompt = buildPrompt(template, planA, planB);
  for (let i = 1; i <= MAX_RETRIES; i++) {
    console.log(`  [opus] ${label} attempt ${i}...`);
    const raw = await opusJudgeOnce(prompt);
    if (!raw) continue;
    try {
      const p = extractJson<JudgeResponse>(raw);
      if (Object.keys(p.planA).length >= 10) {
        console.log(`  [opus] ${label} done.`);
        return p;
      }
      console.log(`  [opus] Only ${Object.keys(p.planA).length} dims, retrying...`);
    } catch { console.log(`  [opus] JSON parse failed, retrying...`); }
  }
  throw new Error(`Opus ${label}: all attempts failed`);
}

// ── o3 judge via OpenAI SDK ───────────────────────────────────────────────

async function o3Judge(
  planA: string, planB: string, template: string, label: string,
): Promise<JudgeResponse> {
  console.log(`  [o3] ${label}...`);
  const result = await gptJudge(planA, planB, template, { model: "o3" });
  console.log(`  [o3] ${label} done.`);
  return {
    planA: result.planA as unknown as DimensionScores,
    planB: result.planB as unknown as DimensionScores,
    overallPreference: result.overallPreference,
    reasoning: result.reasoning,
  };
}

// ── Types ─────────────────────────────────────────────────────────────────

type JudgeFn = (
  planA: string, planB: string, template: string, label: string,
) => Promise<JudgeResponse>;

interface Family { readonly name: string; readonly judge: JudgeFn; }
interface Comparison {
  readonly tag: string;
  readonly leftLabel: string;
  readonly rightLabel: string;
  readonly leftPath: string;
  readonly rightPath: string;
}

interface FamilyResult {
  readonly family: string;
  readonly leftTotal: number;
  readonly rightTotal: number;
  readonly pref1: string;
  readonly pref2: string;
  readonly bias: boolean;
  readonly leftAvg: DimensionScores;
  readonly rightAvg: DimensionScores;
}

async function runFamilyComp(
  family: Family, template: string, dir: string,
  comp: Comparison, leftPlan: string, rightPlan: string,
): Promise<FamilyResult> {
  const { tag, leftLabel, rightLabel } = comp;
  const r1p = join(dir, `judge-${tag}-run1.json`);
  const r2p = join(dir, `judge-${tag}-run2.json`);

  let r1: JudgeResult, r2: JudgeResult;

  if ((await fileExists(r1p)) && (await fileExists(r2p))) {
    console.log(`  [${family.name}] Reusing ${tag}`);
    r1 = JSON.parse(await readFile(r1p, "utf-8")) as JudgeResult;
    r2 = JSON.parse(await readFile(r2p, "utf-8")) as JudgeResult;
  } else {
    const resp1 = await family.judge(leftPlan, rightPlan, template, `${tag} R1 (${leftLabel}=A)`);
    r1 = { run: 1, family: family.name, planALabel: leftLabel, planBLabel: rightLabel, response: resp1 };
    await writeFile(r1p, JSON.stringify(r1, null, 2) + "\n");

    const resp2 = await family.judge(rightPlan, leftPlan, template, `${tag} R2 (${rightLabel}=A)`);
    r2 = { run: 2, family: family.name, planALabel: rightLabel, planBLabel: leftLabel, response: resp2 };
    await writeFile(r2p, JSON.stringify(r2, null, 2) + "\n");
  }

  const leftAvg = avgScores(r1.response.planA, r2.response.planB);
  const rightAvg = avgScores(r1.response.planB, r2.response.planA);
  const p1 = normPref(r1.response.overallPreference, true, leftLabel, rightLabel);
  const p2 = normPref(r2.response.overallPreference, false, leftLabel, rightLabel);

  return {
    family: family.name,
    leftTotal: dimTotal(leftAvg),
    rightTotal: dimTotal(rightAvg),
    pref1: p1,
    pref2: p2,
    bias: p1 !== p2,
    leftAvg,
    rightAvg,
  };
}

// ── Main ──────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  loadEnvFile();

  const families: Family[] = [
    { name: "opus", judge: opusJudge },
  ];

  // Try o3, fall back to o3-mini if needed
  const hasGpt = Boolean(process.env.OPENAI_API_KEY);
  if (hasGpt) {
    families.push({ name: "o3", judge: o3Judge });
  } else {
    console.warn("⚠ OPENAI_API_KEY not set — skipping o3");
  }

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
      ],
    },
  ];

  for (const task of tasks) {
    console.log(`\n${"=".repeat(60)}`);
    console.log(`  ${task.name} (1-10 scale, strong models)`);
    console.log("=".repeat(60));

    const template = await readFile(task.templatePath, "utf-8");

    for (const comp of task.comparisons) {
      console.log(`\n--- ${comp.leftLabel} vs ${comp.rightLabel} ---`);
      const [leftPlan, rightPlan] = await Promise.all([
        readFile(comp.leftPath, "utf-8"),
        readFile(comp.rightPath, "utf-8"),
      ]);

      for (const family of families) {
        const familyDir = join(task.baseDir, family.name);
        await mkdir(familyDir, { recursive: true });

        try {
          const r = await runFamilyComp(family, template, familyDir, comp, leftPlan, rightPlan);
          const delta = r.rightTotal - r.leftTotal;
          console.log(
            `  [${family.name}] ${comp.leftLabel}: ${r.leftTotal.toFixed(1)} | ${comp.rightLabel}: ${r.rightTotal.toFixed(1)} | delta: ${delta > 0 ? "+" : ""}${delta.toFixed(1)} | bias: ${r.bias ? "YES" : "no"}`,
          );
        } catch (err) {
          console.error(`  [${family.name}] FAILED: ${String(err)}`);

          // If o3 fails, try o3-mini
          if (family.name === "o3") {
            console.log(`  Falling back to o3-mini...`);
            const o3MiniFam: Family = {
              name: "o3",
              judge: async (a, b, t, l) => {
                console.log(`  [o3-mini] ${l}...`);
                const result = await gptJudge(a, b, t, { model: "o3-mini" });
                console.log(`  [o3-mini] ${l} done.`);
                return {
                  planA: result.planA as unknown as DimensionScores,
                  planB: result.planB as unknown as DimensionScores,
                  overallPreference: result.overallPreference,
                  reasoning: result.reasoning,
                };
              },
            };
            try {
              const familyDir2 = join(task.baseDir, "o3");
              const r = await runFamilyComp(o3MiniFam, template, familyDir2, comp, leftPlan, rightPlan);
              const delta = r.rightTotal - r.leftTotal;
              console.log(
                `  [o3-mini] ${comp.leftLabel}: ${r.leftTotal.toFixed(1)} | ${comp.rightLabel}: ${r.rightTotal.toFixed(1)} | delta: ${delta > 0 ? "+" : ""}${delta.toFixed(1)} | bias: ${r.bias ? "YES" : "no"}`,
              );
            } catch (err2) {
              console.error(`  [o3-mini] ALSO FAILED: ${String(err2)}`);
            }
          }
        }
      }
    }
  }

  console.log("\n\nAll results saved.");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
