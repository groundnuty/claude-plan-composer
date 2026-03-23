/**
 * Step 1: Auto-enrich ISO 25010 lens prompts from DayTrader source code.
 *
 * Uses Claude Opus with Agent SDK + tools (Read, Glob, Bash) to analyze
 * the DayTrader codebase and produce 100-150 word enriched guidance per lens.
 *
 * Usage: devbox run -- npx tsx eval/experiments/daytrader-opus-enriched/run-enrichment.ts
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "@anthropic-ai/claude-agent-sdk";

const __dirname = dirname(fileURLToPath(import.meta.url));

interface EnrichedLens {
  readonly name: string;
  readonly guidance: string;
}

interface EnrichmentResult {
  readonly enriched_lenses: readonly EnrichedLens[];
}

const ENRICHMENT_PROMPT = `You are preparing analytical instructions for agents that will generate a
migration plan for the DayTrader 7 monolith-to-microservices project.

Read ALL source files in work_dir to understand:
- The EJB structure, entity beans, service classes
- JPA entity relationships (AccountDataBean, OrderDataBean, QuoteDataBean, HoldingDataBean)
- JMS messaging (TopicConnectionFactory, StreamerTopic)
- JSF pages and servlet structure
- Maven module dependencies
- Database schema (tables, foreign keys, joins)

For EACH of these 4 ISO 25010 quality lenses, generate an enriched analysis
prompt of 100-150 words that tells the lens agent:
1. What SPECIFIC aspects of THIS codebase to analyze (name classes, packages, patterns)
2. What SPECIFIC questions to answer (not generic)
3. What SPECIFIC output to produce (not vague)
4. What to READ in the codebase (specific files/packages)

Lenses to enrich:
- security (ISO 25010 Security): authentication, authorization, data protection
- maintainability (ISO 25010 Maintainability): modularity, testability, boundaries
- performance (ISO 25010 Performance Efficiency): latency, throughput, resource usage
- critical-review (Adversarial): challenge assumptions, find weaknesses, propose alternatives

Output as JSON:
{
  "enriched_lenses": [
    {"name": "security", "guidance": "You are analyzing..."},
    {"name": "maintainability", "guidance": "You are analyzing..."},
    {"name": "performance", "guidance": "You are analyzing..."},
    {"name": "critical-review", "guidance": "You are analyzing..."}
  ]
}`;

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

async function runEnrichment(): Promise<EnrichmentResult> {
  console.log("Running enrichment with Claude Opus + tools on DayTrader source...");

  let responseText = "";

  for await (const msg of query({
    prompt: ENRICHMENT_PROMPT,
    options: {
      model: "claude-opus-4-6",
      maxTurns: 30,
      tools: ["Read", "Glob", "Bash"],
      cwd: "/tmp/daytrader-enriched-workdir",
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

  if (responseText.length === 0) {
    throw new Error("Agent SDK returned an empty response");
  }

  console.log(`\nRaw response length: ${responseText.length} chars`);

  const result = extractJson<EnrichmentResult>(responseText);

  // Validate
  if (!result.enriched_lenses || result.enriched_lenses.length !== 4) {
    throw new Error(
      `Expected 4 enriched lenses, got ${result.enriched_lenses?.length ?? 0}`,
    );
  }

  const expectedNames = ["security", "maintainability", "performance", "critical-review"];
  for (const name of expectedNames) {
    const lens = result.enriched_lenses.find((l) => l.name === name);
    if (!lens) {
      throw new Error(`Missing enriched lens: ${name}`);
    }
    const wordCount = lens.guidance.split(/\s+/).length;
    console.log(`  ${name}: ${wordCount} words`);
    if (wordCount < 50 || wordCount > 250) {
      console.warn(`  WARNING: ${name} guidance is ${wordCount} words (expected 100-150)`);
    }
  }

  return result;
}

function formatMarkdown(result: EnrichmentResult): string {
  let md = "# Enriched Lens Guidance for DayTrader 7 Migration\n\n";
  md += "Auto-generated from DayTrader source code analysis using Claude Opus.\n\n";

  for (const lens of result.enriched_lenses) {
    const wordCount = lens.guidance.split(/\s+/).length;
    md += `## ${lens.name} (${wordCount} words)\n\n`;
    md += `${lens.guidance}\n\n`;
  }

  return md;
}

async function main(): Promise<void> {
  const outDir = join(__dirname, "enrichment");
  await mkdir(outDir, { recursive: true });

  const result = await runEnrichment();

  // Save JSON
  const jsonPath = join(outDir, "enriched-lenses.json");
  await writeFile(jsonPath, JSON.stringify(result, null, 2) + "\n");
  console.log(`\nSaved: ${jsonPath}`);

  // Save markdown
  const mdPath = join(outDir, "enriched-lenses.md");
  await writeFile(mdPath, formatMarkdown(result));
  console.log(`Saved: ${mdPath}`);

  // Print summary
  console.log("\n--- Enriched Lenses Summary ---");
  for (const lens of result.enriched_lenses) {
    console.log(`\n[${lens.name}]`);
    console.log(lens.guidance.slice(0, 200) + "...");
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
