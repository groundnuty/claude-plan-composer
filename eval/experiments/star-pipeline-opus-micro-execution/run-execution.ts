/**
 * Micro-execution experiment: Feed C0 and C3 plan sections to fresh agents
 * as implementation specs, compare the IaC outputs.
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { readFile, writeFile, readdir } from "node:fs/promises";
import * as path from "node:path";

const BASE_DIR = path.dirname(new URL(import.meta.url).pathname);

interface ExecutionMetrics {
  readonly filesProduced: number;
  readonly resourcesDefined: number;
  readonly terraformValid: boolean | null;
  readonly validationErrors: number;
  readonly linesOfCode: number;
  readonly agentTurns: number;
  readonly assumptionNotes: number;
  readonly errorHandlingMechanisms: number;
  readonly costUsd: number;
  readonly model: string;
  readonly durationMs: number;
}

function buildPrompt(section: string): string {
  return `You are implementing a cloud pipeline component. Follow this specification EXACTLY.
Produce working infrastructure-as-code (Terraform preferred, CloudFormation acceptable).

The specification:
---
${section}
---

Requirements:
1. Produce complete, valid IaC files (.tf for Terraform)
2. Include all resources mentioned in the specification
3. Add error handling as specified
4. Do NOT add features not mentioned in the specification
5. When the specification is ambiguous, note your assumption in a comment

Write all files to the current directory. After writing all files, run: terraform init && terraform validate`;
}

async function runExecution(
  label: string,
  sectionPath: string,
  outputDir: string,
): Promise<ExecutionMetrics> {
  const section = await readFile(sectionPath, "utf-8");
  const prompt = buildPrompt(section);
  const messages: unknown[] = [];

  console.log(`\n=== Starting ${label} execution ===`);

  for await (const msg of query({
    prompt,
    options: {
      model: "sonnet",
      maxTurns: 30,
      maxBudgetUsd: 1.5,
      tools: ["Read", "Write", "Bash", "Glob"],
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      cwd: outputDir,
      persistSession: false,
    },
  })) {
    messages.push(msg);
    const m = msg as Record<string, unknown>;
    if (m.type === "assistant") {
      const content = (m as any).message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === "text" && block.text) {
            process.stdout.write(".");
          }
        }
      }
    }
  }

  console.log(`\n=== ${label} execution complete ===`);

  // Save session log
  const logLines: string[] = [];
  for (const msg of messages) {
    const m = msg as Record<string, unknown>;
    if (m.type === "assistant") {
      const content = (m as any).message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === "text") {
            logLines.push(`## Assistant\n\n${block.text}\n`);
          }
          if (block.type === "tool_use") {
            logLines.push(
              `## Tool Use: ${block.name}\n\n\`\`\`json\n${JSON.stringify(block.input, null, 2)}\n\`\`\`\n`,
            );
          }
        }
      }
    }
    if (m.type === "tool_result") {
      const content = (m as any).content;
      if (typeof content === "string") {
        logLines.push(`## Tool Result\n\n\`\`\`\n${content.slice(0, 2000)}\n\`\`\`\n`);
      }
    }
  }
  await writeFile(path.join(outputDir, "session-log.md"), logLines.join("\n---\n\n"));

  // Extract result metadata
  const resultMsg = messages.find(
    (m: any) => m.type === "result" && m.subtype === "success",
  ) as any;

  const modelKeys = Object.keys(resultMsg?.modelUsage ?? {});
  const firstModel = modelKeys[0] ?? "unknown";
  const modelUsage = resultMsg?.modelUsage?.[firstModel];
  const costUsd = resultMsg?.total_cost_usd ?? 0;
  const turns = resultMsg?.num_turns ?? 0;
  const durationMs = resultMsg?.duration_ms ?? 0;

  // Count .tf files
  const allFiles = await readdir(outputDir).catch(() => []);
  const tfFiles = allFiles.filter((f: string) => f.endsWith(".tf"));

  // Count resources, lines, assumptions, error handling
  let totalLines = 0;
  let totalResources = 0;
  let totalAssumptions = 0;
  let totalErrorHandling = 0;

  for (const tf of tfFiles) {
    const content = await readFile(path.join(outputDir, tf), "utf-8");
    const lines = content.split("\n");
    totalLines += lines.length;
    for (const line of lines) {
      if (/^resource\s+/.test(line.trim())) totalResources++;
      if (/assumption|NOTE:|ASSUMPTION/i.test(line)) totalAssumptions++;
      if (/retry|timeout|dead_letter|error|circuit.?breaker|fallback|alarm/i.test(line))
        totalErrorHandling++;
    }
  }

  // Check terraform validation
  let terraformValid: boolean | null = null;
  let validationErrors = 0;

  // Check for .terraform directory (terraform init ran)
  const hasTerraform = allFiles.includes(".terraform") || allFiles.some((f: string) => f === ".terraform.lock.hcl");
  if (hasTerraform) {
    // Look for validation output in session log
    const sessionLog = await readFile(path.join(outputDir, "session-log.md"), "utf-8");
    if (/Success! The configuration is valid/.test(sessionLog)) {
      terraformValid = true;
      validationErrors = 0;
    } else if (/Error:/.test(sessionLog) && /terraform validate/.test(sessionLog)) {
      terraformValid = false;
      const errorMatches = sessionLog.match(/Error:/g);
      validationErrors = errorMatches ? errorMatches.length : 1;
    }
  }

  const metrics: ExecutionMetrics = {
    filesProduced: tfFiles.length,
    resourcesDefined: totalResources,
    terraformValid,
    validationErrors,
    linesOfCode: totalLines,
    agentTurns: turns,
    assumptionNotes: totalAssumptions,
    errorHandlingMechanisms: totalErrorHandling,
    costUsd,
    model: firstModel,
    durationMs,
  };

  await writeFile(
    path.join(outputDir, "metrics.json"),
    JSON.stringify(metrics, null, 2),
  );

  console.log(`${label} metrics:`, JSON.stringify(metrics, null, 2));
  return metrics;
}

async function main(): Promise<void> {
  const c0SectionPath = path.join(BASE_DIR, "sections", "c0-queue-section.md");
  const c3SectionPath = path.join(BASE_DIR, "sections", "c3-queue-section.md");
  const c0Dir = path.join(BASE_DIR, "c0-execution");
  const c3Dir = path.join(BASE_DIR, "c3-execution");

  // Run sequentially to stay within budget
  const c0Metrics = await runExecution("C0", c0SectionPath, c0Dir);
  const c3Metrics = await runExecution("C3", c3SectionPath, c3Dir);

  // Generate comparison
  const comparison = `# Micro-Execution: C0 vs C3 Plan Section → IaC

## Section: Pipeline Orchestration, Resource Management, and Error Handling

### Source Plans
- **C0**: Baseline single-lens plan (opus, no multi-lens generation)
- **C3**: Multi-lens merged plan (opus, per-dimension merge)
- **Source experiment**: \`star-pipeline-opus-v2-no-papers\`

### Metrics Comparison

| Metric | C0 | C3 | Delta |
|--------|-----|-----|-------|
| Files produced | ${c0Metrics.filesProduced} | ${c3Metrics.filesProduced} | ${c3Metrics.filesProduced - c0Metrics.filesProduced > 0 ? "+" : ""}${c3Metrics.filesProduced - c0Metrics.filesProduced} |
| Resources defined | ${c0Metrics.resourcesDefined} | ${c3Metrics.resourcesDefined} | ${c3Metrics.resourcesDefined - c0Metrics.resourcesDefined > 0 ? "+" : ""}${c3Metrics.resourcesDefined - c0Metrics.resourcesDefined} |
| Terraform valid | ${c0Metrics.terraformValid ?? "N/A"} | ${c3Metrics.terraformValid ?? "N/A"} | — |
| Validation errors | ${c0Metrics.validationErrors} | ${c3Metrics.validationErrors} | ${c3Metrics.validationErrors - c0Metrics.validationErrors > 0 ? "+" : ""}${c3Metrics.validationErrors - c0Metrics.validationErrors} |
| Lines of code | ${c0Metrics.linesOfCode} | ${c3Metrics.linesOfCode} | ${c3Metrics.linesOfCode - c0Metrics.linesOfCode > 0 ? "+" : ""}${c3Metrics.linesOfCode - c0Metrics.linesOfCode} |
| Agent turns | ${c0Metrics.agentTurns} | ${c3Metrics.agentTurns} | ${c3Metrics.agentTurns - c0Metrics.agentTurns > 0 ? "+" : ""}${c3Metrics.agentTurns - c0Metrics.agentTurns} |
| Assumptions noted | ${c0Metrics.assumptionNotes} | ${c3Metrics.assumptionNotes} | ${c3Metrics.assumptionNotes - c0Metrics.assumptionNotes > 0 ? "+" : ""}${c3Metrics.assumptionNotes - c0Metrics.assumptionNotes} |
| Error handling patterns | ${c0Metrics.errorHandlingMechanisms} | ${c3Metrics.errorHandlingMechanisms} | ${c3Metrics.errorHandlingMechanisms - c0Metrics.errorHandlingMechanisms > 0 ? "+" : ""}${c3Metrics.errorHandlingMechanisms - c0Metrics.errorHandlingMechanisms} |
| Cost (USD) | $${c0Metrics.costUsd.toFixed(2)} | $${c3Metrics.costUsd.toFixed(2)} | $${(c3Metrics.costUsd - c0Metrics.costUsd).toFixed(2)} |
| Duration (sec) | ${(c0Metrics.durationMs / 1000).toFixed(0)} | ${(c3Metrics.durationMs / 1000).toFixed(0)} | ${((c3Metrics.durationMs - c0Metrics.durationMs) / 1000).toFixed(0)} |
| Model | ${c0Metrics.model} | ${c3Metrics.model} | — |

### Execution Details

**C0 Execution:**
- ${c0Metrics.filesProduced} Terraform files, ${c0Metrics.resourcesDefined} resources
- ${c0Metrics.linesOfCode} lines of IaC code
- Agent completed in ${c0Metrics.agentTurns} turns ($${c0Metrics.costUsd.toFixed(2)})

**C3 Execution:**
- ${c3Metrics.filesProduced} Terraform files, ${c3Metrics.resourcesDefined} resources
- ${c3Metrics.linesOfCode} lines of IaC code
- Agent completed in ${c3Metrics.agentTurns} turns ($${c3Metrics.costUsd.toFixed(2)})

### Observations

The C3 plan section is more detailed and prescriptive than C0, with:
- Concrete JSON configurations for AWS Batch compute environments and job definitions
- Specific retry logic with exit code handling
- Idempotency/checkpointing patterns
- Circuit breaker for download failures
- SPOF analysis
- OOM fallback queue design
- DynamoDB conditional writes for race condition prevention
- Monitoring dashboards and alarm thresholds

The C0 plan section provides higher-level guidance without concrete configurations.

### Conclusion

[To be filled after analyzing the actual IaC outputs]
`;

  await writeFile(
    path.join(BASE_DIR, "results", "comparison.md"),
    comparison,
  );

  console.log("\n=== Comparison written to results/comparison.md ===");
}

main().catch(console.error);
