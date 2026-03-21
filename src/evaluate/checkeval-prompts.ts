/**
 * Prompts and constants for CheckEval binary checklist evaluation.
 *
 * Separated from checkeval.ts for file-size compliance (<400 lines each).
 */

// ── Categories ───────────────────────────────────────────────────────────

export const CHECKLIST_CATEGORIES = [
  "technology-decisions",
  "configuration-values",
  "error-handling",
  "cost-analysis",
  "implementation-sequencing",
  "testing-validation",
  "monitoring-operations",
  "reasoning-quality",
] as const;

// ── Generation prompt ────────────────────────────────────────────────────

export const GENERATION_PROMPT = `You are designing an evaluation checklist for software engineering plans.
Generate 25 YES/NO questions that measure whether a plan is SPECIFIC and
ACTIONABLE enough for a developer or autonomous coding agent to execute
without asking clarification questions.

Rules:
- Questions must be SOLUTION-AGNOSTIC — ask whether the plan ADDRESSES
  a concern with specifics, not whether it uses a particular technology
- Each question should distinguish a detailed plan from a vague one
- A YES answer means the plan provides CONCRETE detail (names, numbers,
  configurations, justifications) — not just mentions the topic
- Cover these categories (3-5 questions each):
  1. technology-decisions: specific choices with justification
  2. configuration-values: concrete numbers, parameters, sizing
  3. error-handling: specific failure modes, recovery actions
  4. cost-analysis: worked estimates with real numbers
  5. implementation-sequencing: ordered steps, dependencies
  6. testing-validation: test cases, acceptance criteria
  7. monitoring-operations: metrics, thresholds, alerts
  8. reasoning-quality: trade-offs, alternatives, assumptions

Examples of BAD questions (do NOT generate these):
- "Does it use SQS?" — solution-specific
- "Does it mention compute?" — too generic, every plan passes
- "Does it address error handling?" — too vague

Examples of GOOD questions:
- "Does the plan include a worked cost estimate with actual prices and quantities?"
- "Does the plan enumerate specific failure modes with concrete recovery actions for each?"
- "Does the plan compare at least two technology alternatives with pros/cons before choosing?"

Output as JSON:
{
  "items": [
    {"id": 1, "category": "technology-decisions", "question": "Does the plan ...?"},
    ...
  ]
}`;

// ── Merge prompt ─────────────────────────────────────────────────────────

export const MERGE_PROMPT = `Below are checklist items generated independently by 3 different
AI models (labeled opus, gpt, gemini). Many items overlap in topic.

Your task:
1. Cluster items by topic (e.g., all "cost estimate" items together)
2. For each cluster, select the BEST-WORDED version (most clear, most specific about what YES vs NO means)
3. Keep items that are UNIQUE to one model — these represent diverse perspectives
4. Remove items that are too generic (every plan would pass) or too solution-specific
5. Ensure all 8 categories have at least 3 items
6. Target: exactly 30 items
7. For each final item, note its provenance: [all-3], [opus+gpt], [opus-only], [gpt-only], [gemini-only], etc.

Output as JSON:
{
  "items": [
    {"id": 1, "category": "technology-decisions", "question": "Does the plan ...?", "source": "all-3"},
    ...
  ],
  "mergeNotes": "Brief description of how items were merged"
}`;

// ── Judge prompt template ────────────────────────────────────────────────

export const JUDGE_PROMPT_TEMPLATE = `Read the following software engineering plan carefully.

For each checklist item below, answer YES or NO.
- Answer YES only if the plan provides CONCRETE, SPECIFIC detail on this
  topic — actual names, numbers, configurations, or reasoned justifications.
- Answer NO if the plan only mentions the topic in passing, uses generic
  language, or does not address it at all.

Provide a one-sentence justification for each answer citing specific
content from the plan (or noting its absence).

Output as JSON:
{
  "items": [
    {"id": 1, "answer": "YES", "justification": "Plan specifies r6i.2xlarge with 64GB because STAR needs 35GB RAM"},
    {"id": 2, "answer": "NO", "justification": "Plan mentions error handling but lists no specific failure modes"},
    ...
  ]
}

CHECKLIST:
{CHECKLIST}

PLAN:
{PLAN}`;

// ── Source provenance mapping ────────────────────────────────────────────

type ChecklistSource = "opus" | "gpt" | "gemini" | "merged" | "human";

export const SOURCE_MAP: Record<string, ChecklistSource> = {
  "all-3": "merged",
  "opus+gpt": "merged",
  "opus+gemini": "merged",
  "gpt+gemini": "merged",
  "opus-only": "opus",
  "gpt-only": "gpt",
  "gemini-only": "gemini",
};
