/**
 * Downstream Agent Questions: bias-free plan quality assessment.
 *
 * Gives each plan to a fresh Claude Sonnet agent and asks it to list
 * every question/ambiguity it would need answered before implementing.
 * Fewer questions = better execution specification.
 *
 * 6 plans x 1 API call each = 6 Claude Sonnet calls.
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ── Paths ──────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUTPUT_DIR = join(__dirname, "downstream-agent-questions");

// ── Plan Definitions ───────────────────────────────────────────────────────

interface PlanDef {
  readonly label: string;
  readonly path: string;
}

const PLANS: readonly PlanDef[] = [
  {
    label: "star-c0",
    path: join(
      __dirname,
      "star-pipeline-opus",
      "results",
      "c0",
      "plan-baseline.md",
    ),
  },
  {
    label: "star-c3-simple",
    path: join(
      __dirname,
      "star-pipeline-opus",
      "results",
      "c3",
      "merged-plan.md",
    ),
  },
  {
    label: "star-c3-teams",
    path: join(
      __dirname,
      "star-pipeline-opus",
      "results",
      "c3-teams",
      "merged-plan.md",
    ),
  },
  {
    label: "daytrader-c0",
    path: join(
      __dirname,
      "daytrader",
      "results",
      "c0",
      "plan-baseline.md",
    ),
  },
  {
    label: "daytrader-c3-simple",
    path: join(
      __dirname,
      "daytrader",
      "results",
      "c3",
      "merged-plan.md",
    ),
  },
  {
    label: "daytrader-c3-teams",
    path: join(
      __dirname,
      "daytrader",
      "results",
      "c3-teams",
      "merged-plan.md",
    ),
  },
];

// ── Prompt Template ────────────────────────────────────────────────────────

const PROMPT_TEMPLATE = `You are a software engineering agent about to implement a system based on this plan.
Read the plan carefully.

PLAN:
{PLAN}

List every question you would need answered, every ambiguity you would need clarified,
and every missing detail you would need filled in BEFORE you could start implementing.
Be thorough — flag anything that would block you or force you to make an assumption.

Output as JSON:
{
  "questions": [
    {"category": "missing_detail|ambiguity|unclear_sequence|missing_acceptance_criteria|other", "question": "..."},
    ...
  ],
  "totalQuestions": N,
  "couldStartWithout": true/false,
  "overallReadiness": "ready|mostly_ready|needs_clarification|not_implementable"
}`;

// ── Types ──────────────────────────────────────────────────────────────────

type QuestionCategory =
  | "missing_detail"
  | "ambiguity"
  | "unclear_sequence"
  | "missing_acceptance_criteria"
  | "other";

interface QuestionItem {
  readonly category: QuestionCategory;
  readonly question: string;
}

interface AgentResponse {
  readonly questions: readonly QuestionItem[];
  readonly totalQuestions: number;
  readonly couldStartWithout: boolean;
  readonly overallReadiness:
    | "ready"
    | "mostly_ready"
    | "needs_clarification"
    | "not_implementable";
}

interface PlanResult {
  readonly label: string;
  readonly response: AgentResponse;
  readonly rawText: string;
}

// ── Helpers ────────────────────────────────────────────────────────────────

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

async function runAgentOnce(prompt: string): Promise<string> {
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

async function runAgent(
  prompt: string,
  label: string,
): Promise<string> {
  console.log(`\n--- Running agent for ${label} ---`);

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const responseText = await runAgentOnce(prompt);
      if (responseText.length > 0) {
        console.log(
          `  ${label} complete (attempt ${attempt}). Response length: ${responseText.length}`,
        );
        return responseText;
      }
      console.log(
        `  ${label} attempt ${attempt} returned empty response, retrying...`,
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn(`  ${label} attempt ${attempt} failed: ${errMsg}`);
      if (attempt < MAX_RETRIES) {
        const delayMs = attempt * 5000;
        console.log(`  Retrying in ${delayMs / 1000}s...`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  throw new Error(`${label}: all ${MAX_RETRIES} attempts failed`);
}

// ── Category Breakdown ─────────────────────────────────────────────────────

function countByCategory(
  questions: readonly QuestionItem[],
): Record<QuestionCategory, number> {
  const counts: Record<QuestionCategory, number> = {
    missing_detail: 0,
    ambiguity: 0,
    unclear_sequence: 0,
    missing_acceptance_criteria: 0,
    other: 0,
  };

  for (const q of questions) {
    const cat = q.category in counts ? q.category : "other";
    counts[cat] += 1;
  }

  return counts;
}

// ── Summary Generation ─────────────────────────────────────────────────────

function generateSummary(results: readonly PlanResult[]): string {
  const lines: string[] = [
    "# Downstream Agent Questions: Bias-Free Plan Assessment",
    "",
    "Each plan was given to a fresh Claude Sonnet agent that listed every question,",
    "ambiguity, and missing detail it would need resolved before implementing.",
    "Fewer questions = better execution specification.",
    "",
  ];

  // Main summary table
  lines.push("## Summary");
  lines.push("");
  lines.push(
    "| Plan | Total Questions | Could Start? | Readiness |",
  );
  lines.push(
    "|------|----------------|-------------|-----------|",
  );

  for (const r of results) {
    lines.push(
      `| ${r.label} | ${r.response.totalQuestions} | ${r.response.couldStartWithout ? "yes" : "no"} | ${r.response.overallReadiness} |`,
    );
  }
  lines.push("");

  // Category breakdown
  lines.push("## Breakdown by Category");
  lines.push("");
  lines.push(
    "| Plan | missing_detail | ambiguity | unclear_sequence | missing_acceptance_criteria | other |",
  );
  lines.push(
    "|------|---------------|-----------|-----------------|---------------------------|-------|",
  );

  for (const r of results) {
    const cats = countByCategory(r.response.questions);
    lines.push(
      `| ${r.label} | ${cats.missing_detail} | ${cats.ambiguity} | ${cats.unclear_sequence} | ${cats.missing_acceptance_criteria} | ${cats.other} |`,
    );
  }
  lines.push("");

  // STAR comparison
  lines.push("## STAR Pipeline Opus");
  lines.push("");
  const starResults = results.filter((r) => r.label.startsWith("star-"));
  if (starResults.length === 3) {
    const [c0, c3s, c3t] = starResults;
    lines.push(
      `- **C0**: ${c0.response.totalQuestions} questions (${c0.response.overallReadiness})`,
    );
    lines.push(
      `- **C3-simple**: ${c3s.response.totalQuestions} questions (${c3s.response.overallReadiness})`,
    );
    lines.push(
      `- **C3-teams**: ${c3t.response.totalQuestions} questions (${c3t.response.overallReadiness})`,
    );
    lines.push("");

    const c3sDelta = c3s.response.totalQuestions - c0.response.totalQuestions;
    const c3tDelta = c3t.response.totalQuestions - c0.response.totalQuestions;
    const tVsS = c3t.response.totalQuestions - c3s.response.totalQuestions;
    lines.push(
      `Delta from C0: C3-simple ${c3sDelta >= 0 ? "+" : ""}${c3sDelta}, C3-teams ${c3tDelta >= 0 ? "+" : ""}${c3tDelta}`,
    );
    lines.push(
      `C3-teams vs C3-simple: ${tVsS >= 0 ? "+" : ""}${tVsS} questions`,
    );
  }
  lines.push("");

  // DayTrader comparison
  lines.push("## DayTrader Sonnet");
  lines.push("");
  const dtResults = results.filter((r) => r.label.startsWith("daytrader-"));
  if (dtResults.length === 3) {
    const [c0, c3s, c3t] = dtResults;
    lines.push(
      `- **C0**: ${c0.response.totalQuestions} questions (${c0.response.overallReadiness})`,
    );
    lines.push(
      `- **C3-simple**: ${c3s.response.totalQuestions} questions (${c3s.response.overallReadiness})`,
    );
    lines.push(
      `- **C3-teams**: ${c3t.response.totalQuestions} questions (${c3t.response.overallReadiness})`,
    );
    lines.push("");

    const c3sDelta = c3s.response.totalQuestions - c0.response.totalQuestions;
    const c3tDelta = c3t.response.totalQuestions - c0.response.totalQuestions;
    const tVsS = c3t.response.totalQuestions - c3s.response.totalQuestions;
    lines.push(
      `Delta from C0: C3-simple ${c3sDelta >= 0 ? "+" : ""}${c3sDelta}, C3-teams ${c3tDelta >= 0 ? "+" : ""}${c3tDelta}`,
    );
    lines.push(
      `C3-teams vs C3-simple: ${tVsS >= 0 ? "+" : ""}${tVsS} questions`,
    );
  }
  lines.push("");

  // Interpretation
  lines.push("## Interpretation");
  lines.push("");
  lines.push(
    "Fewer questions means the plan is a better execution specification.",
  );
  lines.push(
    "This metric is bias-free: no LLM preference judgment, just counting what is missing.",
  );
  lines.push("");

  return lines.join("\n");
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("Downstream Agent Questions: Bias-Free Plan Assessment");
  console.log("=".repeat(55));

  await mkdir(OUTPUT_DIR, { recursive: true });

  const results: PlanResult[] = [];

  for (const plan of PLANS) {
    const content = await readFile(plan.path, "utf-8");
    const prompt = PROMPT_TEMPLATE.replace("{PLAN}", content);

    const rawText = await runAgent(prompt, plan.label);

    let response: AgentResponse;
    try {
      response = extractJson<AgentResponse>(rawText);
    } catch (err) {
      console.error(
        `  Failed to parse JSON for ${plan.label}: ${err instanceof Error ? err.message : String(err)}`,
      );
      console.error(`  Raw text (first 500 chars): ${rawText.slice(0, 500)}`);
      // Create a fallback response
      response = {
        questions: [],
        totalQuestions: 0,
        couldStartWithout: false,
        overallReadiness: "not_implementable",
      };
    }

    // Ensure totalQuestions matches actual questions array length
    const normalizedResponse: AgentResponse = {
      ...response,
      totalQuestions: response.questions.length,
    };

    const result: PlanResult = {
      label: plan.label,
      response: normalizedResponse,
      rawText,
    };
    results.push(result);

    // Save individual result
    const outPath = join(OUTPUT_DIR, `${plan.label}-questions.json`);
    await writeFile(
      outPath,
      JSON.stringify(
        { label: plan.label, response: normalizedResponse },
        null,
        2,
      ) + "\n",
    );
    console.log(
      `  Saved: ${outPath} (${normalizedResponse.totalQuestions} questions, ${normalizedResponse.overallReadiness})`,
    );
  }

  // Print summary table
  console.log("\n" + "=".repeat(70));
  console.log("DOWNSTREAM AGENT QUESTIONS: RESULTS");
  console.log("=".repeat(70));
  console.log(
    "\n| Plan              | Total Qs | Could Start? | Readiness            |",
  );
  console.log(
    "|-------------------|----------|-------------|----------------------|",
  );

  for (const r of results) {
    console.log(
      `| ${r.label.padEnd(17)} | ${String(r.response.totalQuestions).padStart(8)} | ${(r.response.couldStartWithout ? "yes" : "no").padEnd(11)} | ${r.response.overallReadiness.padEnd(20)} |`,
    );
  }

  // Category breakdown
  console.log(
    "\n| Plan              | missing_detail | ambiguity | unclear_seq | missing_AC | other |",
  );
  console.log(
    "|-------------------|---------------|-----------|-------------|------------|-------|",
  );

  for (const r of results) {
    const cats = countByCategory(r.response.questions);
    console.log(
      `| ${r.label.padEnd(17)} | ${String(cats.missing_detail).padStart(13)} | ${String(cats.ambiguity).padStart(9)} | ${String(cats.unclear_sequence).padStart(11)} | ${String(cats.missing_acceptance_criteria).padStart(10)} | ${String(cats.other).padStart(5)} |`,
    );
  }

  // Generate and save summary
  const summaryContent = generateSummary(results);
  const summaryPath = join(OUTPUT_DIR, "summary.md");
  await writeFile(summaryPath, summaryContent);
  console.log(`\nSummary saved to: ${summaryPath}`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
