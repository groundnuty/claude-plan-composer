/**
 * STAR v8 — Generate question-based enriched lenses.
 *
 * Uses Agent SDK query() with Read, Glob, Bash tools to read the STAR
 * pipeline codebase + domain-knowledge papers and generate question-based
 * lens guidance.
 *
 * Key difference from v3: Opus model, question-based lenses (~150-170w),
 * domain-knowledge papers as Policy B input.
 *
 * Usage: npx tsx eval/experiments/star-pipeline-opus-v8/generate-lenses.ts
 */

import { writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "@anthropic-ai/claude-agent-sdk";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENRICHMENT_DIR = join(__dirname, "enrichment");

const ENRICHMENT_PROMPT = `You are preparing analytical instructions for agents that will generate a
cloud migration plan for the STAR RNA-seq Transcriptomics Atlas pipeline (HPC/SLURM to AWS).

Read ALL files in work_dir including:
- SLURM scripts in star_pipeline/, R scripts in DESeq2/, tissue list
- domain-knowledge/INDEX.md for reading order
- ALL PDFs in domain-knowledge/ — these are published papers by the team that
  built this pipeline's cloud migration. They contain benchmarks, architectural
  reasoning, and trade-off analyses.

For EACH of these 4 ISO 25010 quality lenses, generate a 150-170 word
enriched prompt that asks domain-relevant QUESTIONS about concerns
the plan must address. Frame as questions, not code pointers.

Lenses to enrich:
1. **security** (~150 words): Genomic data protection during SRA transfer,
   encryption at rest/transit, IAM role scoping, Spot instance reclamation
   exposure (intermediate FASTQ on terminated instances), genome index access
   control, HIPAA/IRB considerations, credential management, audit trail.

2. **maintainability** (~140 words): Pipeline decomposition into testable stages,
   STAR version upgrade path (2.7.x to 2.8.x), tool version pinning (containers,
   conda, system packages), Ensembl genome annotation upgrades (Release 111 to 112),
   workflow orchestration choice and rationale, per-sample parameter configuration,
   independent sample reprocessing capability.

3. **performance** (~160 words): Instance sizing for STAR's 30+ GB memory
   requirement, genome index loading strategy (shared NFS, pre-baked AMI,
   per-instance download), parallelization strategy for 7,250 samples across
   20 tissues, Spot instance interruption handling and fallback, data transfer
   bottleneck identification (SRA download, S3 upload, inter-stage),
   intermediate file storage strategy, early quality filtering (mapping rate
   thresholds), cost and wall-clock projections at different parallelism levels.

4. **critical-review** (~170 words): AWS assumption validity (GCP/Azure
   alternatives), memory ceiling validation beyond 30 GB (sorting + output
   buffering), SRA download failure checkpointing, tissue-specific alignment
   parameters (stranded vs unstranded), numerical reproducibility across
   hardware, alternative aligner consideration (HISAT2, minimap2), workflow
   management alternatives (Nextflow, Cromwell, AWS Batch).

Rules:
- Ask QUESTIONS about architectural concerns
- Do NOT point to specific code files or line numbers
- Reference domain concepts (STAR index, SRA, FASTQ, BAM, GeneCounts, DESeq2,
  Spot instances, tissue types, mapping rate thresholds)
- Each question should be answerable by reading the plan, not the code
- Use information from the domain-knowledge papers to make questions more specific
  (e.g., reference specific benchmarks, instance types, or optimization strategies
  mentioned in the papers)

Output as JSON with name and guidance fields. Format:
\`\`\`json
[
  { "name": "security", "guidance": "..." },
  { "name": "maintainability", "guidance": "..." },
  { "name": "performance", "guidance": "..." },
  { "name": "critical-review", "guidance": "..." }
]
\`\`\``;

function extractJson<T>(text: string): T {
  const codeBlockMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const jsonStr = codeBlockMatch ? codeBlockMatch[1].trim() : text.trim();
  const start = jsonStr.indexOf("[");
  const end = jsonStr.lastIndexOf("]");
  if (start === -1 || end === -1) {
    throw new Error(`No JSON array found:\n${text.slice(0, 500)}`);
  }
  return JSON.parse(jsonStr.slice(start, end + 1)) as T;
}

interface EnrichedLens {
  readonly name: string;
  readonly guidance: string;
}

async function main(): Promise<void> {
  await mkdir(ENRICHMENT_DIR, { recursive: true });

  console.log(
    "Generating enriched question-based lenses (v8 — Policy B, domain papers)...",
  );
  console.log(`Work dir: /tmp/cpc-star-pipeline-v8`);

  let responseText = "";
  for await (const msg of query({
    prompt: ENRICHMENT_PROMPT,
    options: {
      model: "claude-opus-4-6",
      maxTurns: 30,
      tools: ["Read", "Glob", "Bash"],
      cwd: "/tmp/cpc-star-pipeline-v8",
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
        responseText += blocks;
        process.stdout.write(".");
      }
    }
  }
  console.log("\n");

  // Parse the JSON response
  const lenses = extractJson<readonly EnrichedLens[]>(responseText);

  if (lenses.length !== 4) {
    throw new Error(`Expected 4 lenses, got ${lenses.length}`);
  }

  for (const lens of lenses) {
    if (!lens.name || !lens.guidance) {
      throw new Error(`Invalid lens: ${JSON.stringify(lens)}`);
    }
    const wordCount = lens.guidance.split(/\s+/).length;
    console.log(`  ${lens.name}: ${lens.guidance.length} chars, ~${wordCount} words`);
  }

  // Save JSON
  await writeFile(
    join(ENRICHMENT_DIR, "enriched-lenses.json"),
    JSON.stringify(lenses, null, 2) + "\n",
  );
  console.log("Saved enriched-lenses.json");

  // Save markdown
  const md = [
    "# STAR v8 — Enriched Question-Based Lenses (Policy B)",
    "",
    "Generated by Claude Opus using Agent SDK with access to STAR pipeline",
    "SLURM scripts + domain-knowledge papers (Kica et al. 2024, 2025).",
    "",
    ...lenses.map((l) => `## ${l.name}\n\n${l.guidance}\n`),
  ].join("\n");

  await writeFile(join(ENRICHMENT_DIR, "enriched-lenses.md"), md);
  console.log("Saved enriched-lenses.md");

  // Save raw response for debugging
  await writeFile(join(ENRICHMENT_DIR, "raw-response.txt"), responseText);
  console.log("Saved raw-response.txt");
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
