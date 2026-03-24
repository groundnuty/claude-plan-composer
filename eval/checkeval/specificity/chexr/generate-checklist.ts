/**
 * Generate CheXR specificity checklist — 3 models + merge with Opus.
 *
 * Phase 1: Generate items from Opus, GPT-4o, Gemini
 * Phase 2: Merge with Opus (target ~35 items)
 *
 * Usage: devbox run -- npx tsx eval/checkeval/specificity/chexr/generate-checklist.ts
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "@anthropic-ai/claude-agent-sdk";
import OpenAI from "openai";
import { GoogleGenAI } from "@google/genai";
import { loadEnvFile } from "../../../../src/evaluate/gemini-judge.js";
import { buildGenerationPrompt, buildMergePrompt, SOURCE_MAP } from "../config.js";
import type { Checklist, ChecklistItem } from "../../../../src/evaluate/checkeval.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── LLM callers ──────────────────────────────────────────────────────────

async function callClaude(prompt: string, model: string): Promise<string> {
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

async function callOpenAI(prompt: string, model: string): Promise<string> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY not set");
  const client = new OpenAI({ apiKey });
  const response = await client.chat.completions.create({
    model,
    messages: [{ role: "user", content: prompt }],
  });
  const text = response.choices[0]?.message?.content ?? "";
  if (!text) throw new Error(`OpenAI (${model}) returned an empty response`);
  return text;
}

async function callGemini(prompt: string, model: string): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY (or GOOGLE_API_KEY) not set");
  const ai = new GoogleGenAI({ apiKey });
  const response = await ai.models.generateContent({
    model,
    contents: prompt,
  });
  const text = response.text ?? "";
  if (!text) throw new Error(`Gemini (${model}) returned an empty response`);
  return text;
}

// ── JSON parsing ─────────────────────────────────────────────────────────

function extractJson(text: string): Record<string, unknown> {
  const fenceMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const stripped = fenceMatch?.[1]?.trim() ?? text.trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error("No JSON object found in response");
  }
  return JSON.parse(stripped.slice(start, end + 1)) as Record<string, unknown>;
}

interface RawItem {
  readonly id: number;
  readonly category: string;
  readonly question: string;
  readonly source?: string;
}

function parseGenerationItems(text: string, source: string): readonly RawItem[] {
  const parsed = extractJson(text);
  const rawItems = parsed.items;
  if (!Array.isArray(rawItems)) {
    throw new Error("Response missing 'items' array");
  }
  return rawItems.map((raw: any, idx: number) => ({
    id: raw.id ?? idx + 1,
    category: String(raw.category),
    question: String(raw.question),
    source,
  }));
}

// ── Main ──────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  loadEnvFile();
  await mkdir(__dirname, { recursive: true });

  const repoRoot = resolve(__dirname, "../../../..");
  const promptPath = join(repoRoot, "eval/experiments/xr-chexr-opus-v8/prompt.md");
  const taskDescription = await readFile(promptPath, "utf-8");

  console.log("=== Phase 1: Generate items from 3 models ===\n");

  const prompt = buildGenerationPrompt("chexr", taskDescription);

  const models: readonly { name: string; fileName: string; caller: (p: string) => Promise<string> }[] = [
    { name: "Opus", fileName: "raw-opus.json", caller: (p) => callClaude(p, "claude-opus-4-6") },
    { name: "GPT-4o", fileName: "raw-gpt.json", caller: (p) => callOpenAI(p, "gpt-4o") },
    { name: "Gemini", fileName: "raw-gemini.json", caller: (p) => callGemini(p, "gemini-2.5-pro") },
  ];

  for (const model of models) {
    const outputPath = join(__dirname, model.fileName);
    if (existsSync(outputPath)) {
      console.log(`  ${model.name}: already generated, skipping`);
      continue;
    }

    console.log(`  ${model.name}: generating specificity items...`);
    const text = await model.caller(prompt);
    const items = parseGenerationItems(text, model.name.toLowerCase());
    await writeFile(outputPath, JSON.stringify(items, null, 2) + "\n");
    console.log(`  ${model.name}: ${items.length} items`);
  }

  console.log("\n=== Phase 2: Merge with Opus (target ~35 items) ===\n");

  const checklistPath = join(__dirname, "checklist.json");
  if (existsSync(checklistPath)) {
    console.log("  Already merged, loading...");
    const checklist = JSON.parse(await readFile(checklistPath, "utf-8")) as Checklist;
    console.log(`  Loaded: ${checklist.totalItems} items`);
    return;
  }

  const opusItems: readonly RawItem[] = JSON.parse(
    await readFile(join(__dirname, "raw-opus.json"), "utf-8"),
  );
  const gptItems: readonly RawItem[] = JSON.parse(
    await readFile(join(__dirname, "raw-gpt.json"), "utf-8"),
  );
  const geminiItems: readonly RawItem[] = JSON.parse(
    await readFile(join(__dirname, "raw-gemini.json"), "utf-8"),
  );

  const formatted = [
    { label: "OPUS", items: opusItems },
    { label: "GPT", items: gptItems },
    { label: "GEMINI", items: geminiItems },
  ]
    .map(
      ({ label, items }) =>
        `## ${label} (${items.length} items)\n` +
        items.map((i) => `${i.id}. [${i.category}] ${i.question}`).join("\n"),
    )
    .join("\n\n");

  const mergePrompt = buildMergePrompt("chexr");
  const fullPrompt = `${mergePrompt}\n\n${formatted}`;

  console.log("  Merging with Opus...");
  const text = await callClaude(fullPrompt, "claude-opus-4-6");

  const parsed = extractJson(text);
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

  await writeFile(checklistPath, JSON.stringify(checklist, null, 2) + "\n");

  // Also save to experiment directory for easy access
  const experimentChecklistPath = join(
    repoRoot,
    "eval/experiments/xr-chexr-opus-v8/specificity-checklist.json",
  );
  await writeFile(experimentChecklistPath, JSON.stringify(checklist, null, 2) + "\n");

  // Human-readable markdown
  const md =
    `# CHEXR Specificity Checklist (${checklist.totalItems} items)\n\n` +
    `Generated by: ${checklist.generatedBy.join(", ")}\n` +
    `Merged by: ${checklist.mergedBy}\n` +
    `Categories: ${checklist.categories.join(", ")}\n\n` +
    checklist.items
      .map((item) => `${item.id}. [${item.category}] ${item.question} (source: ${item.source})`)
      .join("\n");
  await writeFile(join(__dirname, "checklist.md"), md + "\n");

  console.log(`  Merged: ${checklist.totalItems} items in ${categories.length} categories`);

  const catCounts: Record<string, number> = {};
  for (const item of checklist.items) {
    catCounts[item.category] = (catCounts[item.category] ?? 0) + 1;
  }
  for (const [cat, count] of Object.entries(catCounts).sort()) {
    const warning = count < 2 ? " WARNING: BELOW MINIMUM" : "";
    console.log(`    ${cat}: ${count}${warning}`);
  }
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
