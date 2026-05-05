/**
 * Generate IDP-specific specificity checklist from 3 models (Opus, GPT-4o, Gemini),
 * then merge with Opus to ~35 items.
 *
 * Usage: npx tsx eval/experiments/kubecon-idp-opus-v8/generate-checklist.ts
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "@anthropic-ai/claude-agent-sdk";
import OpenAI from "openai";
import { GoogleGenAI } from "@google/genai";
import { loadEnvFile } from "../../../src/evaluate/gemini-judge.js";
import { SOURCE_MAP } from "../../../src/evaluate/checkeval-prompts.js";
import type { Checklist, ChecklistItem } from "../../../src/evaluate/checkeval.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── IDP-specific generation prompt ──────────────────────────────────────

const IDP_GENERATION_PROMPT = `You are designing an evaluation checklist for a Backend-First Internal Developer Platform (IDP) design plan.

The plan addresses:
- A Kubernetes-based control plane where developers declare infrastructure needs and the platform provisions automatically
- 15-person platform engineering team, 50+ application developers
- AWS immediate, multi-cloud (GCP, Azure) within 6 months
- 3 environments (dev, staging, production) with different cost/security profiles
- SOC2 Type II compliance with 8-week audit deadline
- Migration of 200+ existing Terraform-managed resources
- GitOps-based infrastructure provisioning, policy enforcement, secret management
- Developer self-service without Kubernetes expertise

Generate 25 YES/NO questions that measure whether the plan is SPECIFIC and
ACTIONABLE enough for a platform engineering team or autonomous agent to execute
without asking clarification questions.

Rules:
- Questions must be SOLUTION-AGNOSTIC — ask whether the plan ADDRESSES
  a concern with specifics, not whether it uses a particular technology
- Each question should distinguish a detailed plan from a vague one
- A YES answer means the plan provides CONCRETE detail (names, numbers,
  configurations, justifications) — not just mentions the topic
- Cover these categories (3-4 questions each):
  1. infrastructure-architecture: control plane design, abstraction layer, GitOps patterns, multi-environment
  2. security-compliance: SOC2 controls, encryption, RBAC, audit trail, policy enforcement
  3. migration-strategy: Terraform coexistence, import sequence, rollback, state management
  4. developer-experience: self-service interface, provisioning workflow, error feedback, onboarding
  5. cost-operations: sizing enforcement, cost visibility, monitoring, alerting, backup
  6. implementation-sequencing: phases, dependencies, timeline, team allocation
  7. multi-cloud-readiness: abstraction portability, provider lifecycle, API coverage gaps
  8. testing-validation: dry-run, staging pipeline, compliance verification, disaster recovery

Examples of BAD questions (do NOT generate these):
- "Does it use Crossplane?" — solution-specific
- "Does it mention security?" — too generic, every plan passes
- "Does it address compliance?" — too vague

Examples of GOOD questions:
- "Does the plan specify which SOC2 Type II controls are enforced automatically by the policy engine, listing at least 5 specific controls (e.g., CC6.1 encryption at rest, CC6.6 network segmentation) and the enforcement mechanism for each?"
- "Does the plan define the developer-facing API schema for requesting infrastructure, including at least: the fields developers must provide, the fields auto-populated by the platform, and a concrete example request for provisioning a database?"
- "Does the plan provide a migration sequence for Terraform resources that specifies: which resource types are migrated first, the state import mechanism, the validation step before cutting over, and the rollback procedure if import fails?"

Output as JSON:
{
  "items": [
    {"id": 1, "category": "infrastructure-architecture", "question": "Does the plan ...?"},
    ...
  ]
}`;

const IDP_MERGE_PROMPT = `Below are checklist items generated independently by 3 different
AI models (labeled opus, gpt, gemini) for evaluating a Backend-First Internal Developer Platform design plan.

The IDP plan covers: Kubernetes control plane, GitOps, policy enforcement, SOC2 compliance,
Terraform migration, multi-cloud, developer self-service, and cost management.

Your task:
1. Cluster items by topic (e.g., all "Terraform migration" items together)
2. For each cluster, select the BEST-WORDED version (most clear, most specific about what YES vs NO means)
3. Keep items that are UNIQUE to one model — these represent diverse perspectives
4. Remove items that are too generic (every plan would pass) or too solution-specific
5. Ensure all 8 categories have at least 3 items
6. Target: exactly 35 items
7. For each final item, note its provenance: [all-3], [opus+gpt], [opus-only], [gpt-only], [gemini-only], etc.

Output as JSON:
{
  "items": [
    {"id": 1, "category": "infrastructure-architecture", "question": "Does the plan ...?", "source": "all-3"},
    ...
  ],
  "mergeNotes": "Brief description of how items were merged"
}`;

// ── Helpers ──────────────────────────────────────────────────────────────

async function collectAgentText(prompt: string, model: string): Promise<string> {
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
        readonly content?: readonly { readonly type: string; readonly text?: string }[];
      };
      const blocks = (message.content ?? [])
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("\n");
      if (blocks) text += blocks;
    }
  }
  if (text.length === 0) {
    throw new Error(`Agent SDK (${model}) returned an empty response`);
  }
  return text;
}

function parseGenerationResponse(text: string, model: string): ChecklistItem[] {
  const fenceMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const stripped = fenceMatch?.[1]?.trim() ?? text.trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error(`No JSON found in ${model} generation response`);
  }
  const parsed = JSON.parse(stripped.slice(start, end + 1)) as Record<string, unknown>;
  const rawItems = parsed.items;
  if (!Array.isArray(rawItems)) {
    throw new Error(`${model} generation response missing 'items' array`);
  }
  const source = model as ChecklistItem["source"];
  return rawItems.map((raw: any, idx: number) => ({
    id: raw.id ?? idx + 1,
    category: String(raw.category),
    question: String(raw.question),
    source,
  }));
}

// ── Main ─────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  loadEnvFile();

  const outDir = resolve(__dirname, "../../checkeval/specificity/kubecon-idp");
  await mkdir(outDir, { recursive: true });

  console.log("=== Generating checklist items from 3 models ===\n");

  // Generate from Opus
  console.log("Generating from Opus...");
  const opusText = await collectAgentText(IDP_GENERATION_PROMPT, "claude-opus-4-6");
  const opusItems = parseGenerationResponse(opusText, "opus");
  console.log(`  Opus: ${opusItems.length} items`);

  // Generate from GPT-4o
  console.log("Generating from GPT-4o...");
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY not set");
  const openai = new OpenAI({ apiKey });
  const gptResponse = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [{ role: "user", content: IDP_GENERATION_PROMPT }],
  });
  const gptText = gptResponse.choices[0]?.message?.content ?? "";
  if (!gptText) throw new Error("GPT returned empty response");
  const gptItems = parseGenerationResponse(gptText, "gpt");
  console.log(`  GPT-4o: ${gptItems.length} items`);

  // Generate from Gemini
  console.log("Generating from Gemini...");
  const geminiKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
  if (!geminiKey) throw new Error("GEMINI_API_KEY not set");
  const ai = new GoogleGenAI({ apiKey: geminiKey });
  const geminiResponse = await ai.models.generateContent({
    model: "gemini-2.5-pro",
    contents: IDP_GENERATION_PROMPT,
  });
  const geminiText = geminiResponse.text ?? "";
  if (!geminiText) throw new Error("Gemini returned empty response");
  const geminiItems = parseGenerationResponse(geminiText, "gemini");
  console.log(`  Gemini: ${geminiItems.length} items`);

  // Merge with Opus
  console.log("\n=== Merging with Opus ===\n");

  const allItems = [
    { model: "opus", items: opusItems },
    { model: "gpt", items: gptItems },
    { model: "gemini", items: geminiItems },
  ];

  const formatted = allItems
    .map(
      ({ model, items }) =>
        `## ${model.toUpperCase()} (${items.length} items)\n` +
        items.map((i) => `${i.id}. [${i.category}] ${i.question}`).join("\n"),
    )
    .join("\n\n");

  const mergePrompt = `${IDP_MERGE_PROMPT}\n\n${formatted}`;
  const mergeText = await collectAgentText(mergePrompt, "claude-opus-4-6");

  // Parse merge response
  const fenceMatch = mergeText.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const stripped = fenceMatch?.[1]?.trim() ?? mergeText.trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error("No JSON found in merge response");
  }

  const parsed = JSON.parse(stripped.slice(start, end + 1)) as Record<string, unknown>;
  const rawItems = parsed.items;
  if (!Array.isArray(rawItems)) {
    throw new Error("Merge response missing 'items' array");
  }

  const items: ChecklistItem[] = rawItems.map((raw: any, idx: number) => {
    const rawSource = String(raw.source ?? "merged");
    const mappedSource = SOURCE_MAP[rawSource] ?? "merged";
    return {
      id: idx + 1,
      category: String(raw.category),
      question: String(raw.question),
      source: mappedSource,
    };
  });

  const categories = [...new Set(items.map((i) => i.category))].sort();

  const checklist: Checklist = {
    items,
    generatedBy: ["opus", "gpt", "gemini"],
    mergedBy: "opus",
    totalItems: items.length,
    categories,
  };

  // Save JSON
  await writeFile(
    join(outDir, "checklist.json"),
    JSON.stringify(checklist, null, 2) + "\n",
  );
  console.log(`\nSaved checklist.json: ${items.length} items in ${categories.length} categories`);

  // Save markdown
  const mdLines: string[] = [];
  mdLines.push(`# KubeCon IDP Specificity Checklist (${items.length} items)\n`);
  mdLines.push(`Generated by: ${checklist.generatedBy.join(", ")}`);
  mdLines.push(`Merged by: ${checklist.mergedBy}`);
  mdLines.push(`Categories: ${categories.join(", ")}\n`);
  for (const item of items) {
    mdLines.push(
      `${item.id}. [${item.category}] ${item.question} (source: ${item.source})`,
    );
  }
  await writeFile(join(outDir, "checklist.md"), mdLines.join("\n") + "\n");
  console.log("Saved checklist.md");

  console.log(`\nCategories: ${categories.join(", ")}`);
  for (const cat of categories) {
    const count = items.filter((i) => i.category === cat).length;
    console.log(`  ${cat}: ${count}`);
  }
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
