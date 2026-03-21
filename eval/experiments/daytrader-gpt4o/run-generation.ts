/**
 * Cross-model generation: GPT-4o plans for DayTrader.
 *
 * Generates C0 (baseline, no lens) and C3 (4 lenses) plans using
 * OpenAI GPT-4o instead of Claude. The merge and judging steps
 * still use Claude, testing cross-model pipeline value.
 *
 * Requires OPENAI_API_KEY in .env or environment.
 */

import OpenAI from "openai";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile } from "../../../src/evaluate/gemini-judge.js";

loadEnvFile();

const __dirname = dirname(fileURLToPath(import.meta.url));

const LENSES: ReadonlyMap<string, string> = new Map([
  [
    "security",
    "Focus on security aspects: authentication, authorization, data protection, encryption, vulnerability prevention, secure communication, input validation, audit logging.",
  ],
  [
    "maintainability",
    "Focus on maintainability: code modularity, separation of concerns, dependency management, technical debt reduction, documentation, testing strategy, CI/CD pipeline design.",
  ],
  [
    "performance",
    "Focus on performance and scalability: response times, throughput, resource utilization, caching strategies, load balancing, horizontal scaling, database optimization.",
  ],
  [
    "critical-review",
    "Act as a critical reviewer. Challenge assumptions, identify risks, find gaps, question trade-offs. What could go wrong? What's missing? What alternatives exist?",
  ],
]);

interface GenerationResult {
  readonly name: string;
  readonly chars: number;
  readonly tokens: number;
}

async function generatePlan(
  client: OpenAI,
  prompt: string,
  name: string,
  guidance: string,
  outputDir: string,
): Promise<GenerationResult> {
  const fullPrompt = guidance
    ? `${prompt}\n\n## Lens Focus\n${guidance}\n\nGenerate a comprehensive plan with this lens as your primary perspective.`
    : prompt;

  console.log(`Generating ${name}...`);
  const response = await client.chat.completions.create({
    model: "gpt-4o",
    messages: [{ role: "user", content: fullPrompt }],
    max_tokens: 16000,
  });

  const content = response.choices[0]?.message?.content ?? "";
  const filename = name === "baseline" ? "plan-baseline.md" : `plan-${name}.md`;
  await writeFile(join(outputDir, filename), content);

  const totalTokens = response.usage?.total_tokens ?? 0;
  console.log(`  ${name}: ${content.length} chars, ${totalTokens} tokens`);

  return { name, chars: content.length, tokens: totalTokens };
}

async function main(): Promise<void> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY not set in environment or .env file");
  }

  const client = new OpenAI({ apiKey });
  const prompt = await readFile(join(__dirname, "prompt.md"), "utf-8");

  const results: GenerationResult[] = [];

  // C0: baseline (no lens)
  console.log("=== C0 Baseline ===");
  results.push(
    await generatePlan(client, prompt, "baseline", "", join(__dirname, "c0")),
  );

  // C3: 4 lenses
  console.log("\n=== C3: 4 Lenses ===");
  for (const [name, guidance] of LENSES) {
    results.push(
      await generatePlan(client, prompt, name, guidance, join(__dirname, "c3")),
    );
  }

  // Summary
  console.log("\n=== Summary ===");
  let totalTokens = 0;
  for (const r of results) {
    console.log(`  ${r.name}: ${r.chars} chars, ${r.tokens} tokens`);
    totalTokens += r.tokens;
  }
  console.log(`  Total tokens: ${totalTokens}`);
  console.log("\nDone. Plans saved to c0/ and c3/");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
