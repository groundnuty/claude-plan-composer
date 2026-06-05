/**
 * Tier 4 expert-form simulation evaluator.
 *
 * Runs human expert checklists with LLM judges using D/P/M scoring
 * (Discovered / Partial / Missed). Reusable module for any task domain.
 */

import { readFile } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { HAIKU_DEFAULT } from "../types/models.js";

// ── Types ────────────────────────────────────────────────────────────────

export interface ExpertFormInput {
  readonly plans: readonly { readonly label: string; readonly path: string }[];
  readonly checklist: readonly {
    readonly item: string;
    readonly importance?: string;
  }[];
  readonly targetedQuestions: readonly string[];
  readonly critiquePrompt: string;
  readonly judges: readonly string[];
  readonly humanAnswers?: ExpertFormOutput;
}

export type Verdict = "Discovered" | "Partial" | "Missed";

export interface ChecklistVerdict {
  readonly item: string;
  readonly verdicts: Readonly<Record<string, Verdict>>;
  readonly reasoning: string;
}

export interface PreferenceAnswer {
  readonly question: string;
  readonly preference: string;
  readonly why: string;
}

export interface ExpertPlanScore {
  readonly discovered: number;
  readonly partial: number;
  readonly missed: number;
  readonly total: number;
  readonly percentage: number;
}

export interface ExpertFormOutput {
  readonly evaluator: string;
  readonly date: string;
  readonly groundTruth: readonly ChecklistVerdict[];
  readonly targetedQuestions: readonly PreferenceAnswer[];
  readonly perPlanCritique: Readonly<Record<string, string>>;
  readonly scores: Readonly<Record<string, ExpertPlanScore>>;
}

// ── Prompt builders ──────────────────────────────────────────────────────

const DPM_DEFINITIONS = `
Verdict definitions:
- Discovered = plan proposes a concrete, implementable approach for this item
- Partial = plan mentions the concern but is vague or incomplete
- Missed = plan does not address this item at all

You MUST quote specific plan text as justification for your verdict.`.trim();

/**
 * Build a prompt for judging one checklist item against one plan.
 */
export function buildChecklistJudgePrompt(
  item: string,
  planText: string,
  planLabel: string,
): string {
  return [
    `You are an expert evaluator assessing plan "${planLabel}".`,
    "",
    DPM_DEFINITIONS,
    "",
    `## Checklist item`,
    item,
    "",
    `## Plan text`,
    planText,
    "",
    `Respond with a JSON object:`,
    `{"verdict": "Discovered" | "Partial" | "Missed", "reasoning": "<quote plan text and explain>"}`,
  ].join("\n");
}

/**
 * Build a prompt for a preference question across all plans.
 */
export function buildPreferenceJudgePrompt(
  question: string,
  plans: readonly { readonly label: string; readonly text: string }[],
): string {
  const planSections = plans
    .map((p) => `## Plan: ${p.label}\n${p.text}`)
    .join("\n\n");

  return [
    `You are an expert evaluator comparing multiple plans.`,
    "",
    `## Question`,
    question,
    "",
    planSections,
    "",
    `Respond with a JSON object:`,
    `{"preference": "<plan label>", "why": "<reasoning>"}`,
  ].join("\n");
}

/**
 * Build a prompt for free-text critique of a single plan.
 */
export function buildCritiqueJudgePrompt(
  critiquePrompt: string,
  planText: string,
  planLabel: string,
): string {
  return [
    `You are an expert evaluator critiquing plan "${planLabel}".`,
    "",
    `## Evaluation criteria`,
    critiquePrompt,
    "",
    `## Plan text`,
    planText,
    "",
    `Provide a detailed free-text critique. Focus on strengths, weaknesses, and missing elements.`,
  ].join("\n");
}

// ── Parsing ──────────────────────────────────────────────────────────────

/**
 * Extract D/P/M verdict and reasoning from an LLM response.
 * Handles markdown fences, lowercase verdicts, and extra surrounding text.
 */
export function parseChecklistVerdict(response: string): {
  readonly verdict: Verdict;
  readonly reasoning: string;
} {
  // Try JSON parse first
  const fenceMatch = response.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const stripped = fenceMatch?.[1]?.trim() ?? response.trim();

  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");

  if (start !== -1 && end !== -1) {
    try {
      const parsed = JSON.parse(stripped.slice(start, end + 1)) as Record<
        string,
        unknown
      >;
      const rawVerdict = String(parsed["verdict"] ?? "");
      const reasoning = String(parsed["reasoning"] ?? "");
      const verdict = normalizeVerdict(rawVerdict);
      if (verdict) {
        return { verdict, reasoning };
      }
    } catch {
      // Fall through to regex
    }
  }

  // Regex fallback: find verdict keyword in text
  const verdictMatch = response.match(/\b(discovered|partial|missed)\b/i);
  if (verdictMatch?.[1]) {
    const verdict = normalizeVerdict(verdictMatch[1]);
    if (verdict) {
      return { verdict, reasoning: response.trim() };
    }
  }

  return { verdict: "Missed", reasoning: response.trim() };
}

function normalizeVerdict(raw: string): Verdict | undefined {
  const lower = raw.toLowerCase().trim();
  if (lower === "discovered") return "Discovered";
  if (lower === "partial") return "Partial";
  if (lower === "missed") return "Missed";
  return undefined;
}

// ── Scoring ──────────────────────────────────────────────────────────────

/**
 * Compute per-plan D/P/M counts and percentages from checklist verdicts.
 */
export function computeScores(
  verdicts: readonly ChecklistVerdict[],
  planLabels: readonly string[],
): Readonly<Record<string, ExpertPlanScore>> {
  const scores: Record<string, ExpertPlanScore> = {};

  for (const label of planLabels) {
    let discovered = 0;
    let partial = 0;
    let missed = 0;

    for (const v of verdicts) {
      const verdict = v.verdicts[label];
      if (verdict === "Discovered") discovered++;
      else if (verdict === "Partial") partial++;
      else missed++;
    }

    const total = verdicts.length;
    const percentage =
      total > 0 ? ((discovered + partial * 0.5) / total) * 100 : 0;

    scores[label] = { discovered, partial, missed, total, percentage };
  }

  return scores;
}

// ── Orchestrator ─────────────────────────────────────────────────────────

/** Collect text output from an Agent SDK query stream. */
async function collectAgentText(
  prompt: string,
  model: string,
): Promise<string> {
  let text = "";
  for await (const msg of query({
    prompt,
    options: {
      model,
      maxTurns: 3,
      tools: [],
      permissionMode: "bypassPermissions" as const,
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
      (msg as Record<string, unknown>).message !== undefined
    ) {
      const message = (msg as Record<string, unknown>).message as {
        readonly content?: readonly {
          readonly type: string;
          readonly text?: string;
        }[];
      };
      const blocks = (message.content ?? [])
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("\n");
      if (blocks) {
        text += blocks;
      }
    }
  }
  if (text.length === 0) {
    throw new Error(`Agent SDK (${model}) returned an empty response`);
  }
  return text;
}

/**
 * Run the full expert-form evaluation: checklist items, targeted questions,
 * and per-plan critique across all judges.
 */
export async function runExpertFormEvaluation(
  input: ExpertFormInput,
): Promise<ExpertFormOutput> {
  const planTexts = await Promise.all(
    input.plans.map(async (p) => ({
      label: p.label,
      text: await readFile(p.path, "utf-8"),
    })),
  );

  const planLabels = planTexts.map((p) => p.label);

  // Use first judge for evaluation (multi-judge can be added later)
  const judge = input.judges[0] ?? HAIKU_DEFAULT;

  // Evaluate checklist items: one call per item per plan
  const groundTruth: ChecklistVerdict[] = [];
  for (const checkItem of input.checklist) {
    const verdicts: Record<string, Verdict> = {};
    let lastReasoning = "";

    for (const plan of planTexts) {
      const prompt = buildChecklistJudgePrompt(
        checkItem.item,
        plan.text,
        plan.label,
      );
      const response = await collectAgentText(prompt, judge);
      const parsed = parseChecklistVerdict(response);
      verdicts[plan.label] = parsed.verdict;
      lastReasoning = parsed.reasoning;
    }

    groundTruth.push({
      item: checkItem.item,
      verdicts: { ...verdicts },
      reasoning: lastReasoning,
    });
  }

  // Targeted preference questions
  const targetedAnswers: PreferenceAnswer[] = [];
  for (const question of input.targetedQuestions) {
    const prompt = buildPreferenceJudgePrompt(question, planTexts);
    const response = await collectAgentText(prompt, judge);

    // Parse preference response
    const fenceMatch = response.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
    const stripped = fenceMatch?.[1]?.trim() ?? response.trim();
    const start = stripped.indexOf("{");
    const end = stripped.lastIndexOf("}");

    let preference = "";
    let why = "";
    if (start !== -1 && end !== -1) {
      try {
        const parsed = JSON.parse(stripped.slice(start, end + 1)) as Record<
          string,
          unknown
        >;
        preference = String(parsed["preference"] ?? "");
        why = String(parsed["why"] ?? "");
      } catch {
        preference = response.trim();
        why = "";
      }
    }

    targetedAnswers.push({ question, preference, why });
  }

  // Per-plan critique
  const perPlanCritique: Record<string, string> = {};
  for (const plan of planTexts) {
    const prompt = buildCritiqueJudgePrompt(
      input.critiquePrompt,
      plan.text,
      plan.label,
    );
    const response = await collectAgentText(prompt, judge);
    perPlanCritique[plan.label] = response.trim();
  }

  const scores = computeScores(groundTruth, planLabels);

  return {
    evaluator: judge,
    date: new Date().toISOString().slice(0, 10),
    groundTruth,
    targetedQuestions: targetedAnswers,
    perPlanCritique: { ...perPlanCritique },
    scores,
  };
}
