/**
 * Structural metrics: zero-LLM bias-free plan analysis.
 *
 * Computes text-based metrics (word count, sections, steps, technology names,
 * numerical specifications, acceptance criteria, phase markers) for 6 plans
 * across STAR opus and DayTrader sonnet experiments.
 *
 * No API calls — pure regex/text analysis.
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ── Paths ──────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUTPUT_DIR = join(__dirname, "structural-metrics");

// ── Plan Definitions ───────────────────────────────────────────────────────

interface PlanDef {
  readonly label: string;
  readonly variant: string;
  readonly path: string;
}

interface TaskDef {
  readonly name: string;
  readonly filePrefix: string;
  readonly plans: readonly PlanDef[];
}

const TASKS: readonly TaskDef[] = [
  {
    name: "STAR Pipeline Opus",
    filePrefix: "star",
    plans: [
      {
        label: "C0",
        variant: "c0",
        path: join(
          __dirname,
          "star-pipeline-opus",
          "results",
          "c0",
          "plan-baseline.md",
        ),
      },
      {
        label: "C3-simple",
        variant: "c3-simple",
        path: join(
          __dirname,
          "star-pipeline-opus",
          "results",
          "c3",
          "merged-plan.md",
        ),
      },
      {
        label: "C3-teams",
        variant: "c3-teams",
        path: join(
          __dirname,
          "star-pipeline-opus",
          "results",
          "c3-teams",
          "merged-plan.md",
        ),
      },
    ],
  },
  {
    name: "DayTrader Sonnet",
    filePrefix: "daytrader",
    plans: [
      {
        label: "C0",
        variant: "c0",
        path: join(
          __dirname,
          "daytrader",
          "results",
          "c0",
          "plan-baseline.md",
        ),
      },
      {
        label: "C3-simple",
        variant: "c3-simple",
        path: join(
          __dirname,
          "daytrader",
          "results",
          "c3",
          "merged-plan.md",
        ),
      },
      {
        label: "C3-teams",
        variant: "c3-teams",
        path: join(
          __dirname,
          "daytrader",
          "results",
          "c3-teams",
          "merged-plan.md",
        ),
      },
    ],
  },
];

// ── Technology Name Lists ──────────────────────────────────────────────────

const TECH_NAMES: readonly string[] = [
  // General
  "Redis",
  "Kafka",
  "S3",
  "EC2",
  "Fargate",
  "Docker",
  "Kubernetes",
  "PostgreSQL",
  "MySQL",
  "MongoDB",
  "Terraform",
  "Istio",
  "OpenTelemetry",
  "Prometheus",
  "Grafana",
  "Jenkins",
  "GitHub Actions",
  "ArgoCD",
  "Helm",
  // STAR-specific
  "STAR",
  "STARsolo",
  "Nextflow",
  "Snakemake",
  "AWS Batch",
  "Cromwell",
  "WDL",
  "SRA",
  "FASTQ",
  "BAM",
  "SAM",
  // DayTrader-specific
  "Liberty",
  "WebSphere",
  "EJB",
  "Servlet",
  "COBOL",
  "Strangler Fig",
  "Circuit Breaker",
  "GDPR",
  // DeepFRI-specific
  "TensorFlow",
  "PyTorch",
  "GCN",
  "MMseqs2",
  "FoldComp",
  "ONNX",
];

// ── Metrics ────────────────────────────────────────────────────────────────

interface PlanMetrics {
  readonly words: number;
  readonly sections: number;
  readonly numberedSteps: number;
  readonly technologyNames: number;
  readonly technologiesFound: readonly string[];
  readonly numericalSpecs: number;
  readonly acceptanceCriteria: number;
  readonly phaseMarkers: number;
}

function computeMetrics(content: string): PlanMetrics {
  const lines = content.split("\n");

  // 1. Word count
  const words = content
    .split(/\s+/)
    .filter((w) => w.length > 0).length;

  // 2. Section count: lines matching /^#{1,6}\s/
  const sections = lines.filter((line) => /^#{1,6}\s/.test(line)).length;

  // 3. Numbered step count: /^\d+\./ or /^- \[/ or /Step \d+/i
  const numberedSteps = lines.filter(
    (line) =>
      /^\d+\./.test(line.trim()) ||
      /^- \[/.test(line.trim()) ||
      /Step \d+/i.test(line),
  ).length;

  // 4. Technology names (unique, case-insensitive)
  const contentLower = content.toLowerCase();
  const technologiesFound = TECH_NAMES.filter((tech) =>
    contentLower.includes(tech.toLowerCase()),
  );
  const technologyNames = technologiesFound.length;

  // 5. Numerical specifications
  const numericalSpecRegex =
    /\d+\s*(GB|MB|TB|KB|ms|s|sec|min|hour|h|days?|\$|USD|EUR|%|RPS|QPS|TPS|vCPU|CPU|cores?|nodes?|instances?)/gi;
  const numericalSpecMatches = content.match(numericalSpecRegex);
  const numericalSpecs = numericalSpecMatches
    ? numericalSpecMatches.length
    : 0;

  // 6. Acceptance criteria markers
  const acceptanceCriteriaRegex =
    /acceptance criteria|done when|verify that|success criteria|must pass|should produce|expected output|validation|checkpoint/gi;
  const acMatches = content.match(acceptanceCriteriaRegex);
  const acceptanceCriteria = acMatches ? acMatches.length : 0;

  // 7. Phase/sequence markers
  const phaseMarkerRegex =
    /Phase \d|Step \d|First,|Then,|After |Before |Next,|Finally,|Subsequently/gi;
  const pmMatches = content.match(phaseMarkerRegex);
  const phaseMarkers = pmMatches ? pmMatches.length : 0;

  return {
    words,
    sections,
    numberedSteps,
    technologyNames,
    technologiesFound,
    numericalSpecs,
    acceptanceCriteria,
    phaseMarkers,
  };
}

// ── Table Formatting ───────────────────────────────────────────────────────

type MetricKey = Exclude<keyof PlanMetrics, "technologiesFound">;

const METRIC_LABELS: readonly { readonly key: MetricKey; readonly label: string }[] = [
  { key: "words", label: "Words" },
  { key: "sections", label: "Sections" },
  { key: "numberedSteps", label: "Numbered steps" },
  { key: "technologyNames", label: "Technology names (unique)" },
  { key: "numericalSpecs", label: "Numerical specifications" },
  { key: "acceptanceCriteria", label: "Acceptance criteria markers" },
  { key: "phaseMarkers", label: "Phase/sequence markers" },
];

function formatTable(
  taskName: string,
  metricsMap: ReadonlyMap<string, PlanMetrics>,
): string {
  const variants = [...metricsMap.keys()];
  const lines: string[] = [];

  lines.push(`## ${taskName}`);
  lines.push("");

  // Header
  const header = `| Metric | ${variants.join(" | ")} |`;
  const separator = `|--------|${variants.map(() => "--------").join("|")}|`;
  lines.push(header);
  lines.push(separator);

  // Data rows
  for (const { key, label } of METRIC_LABELS) {
    const values = variants.map((v) => {
      const m = metricsMap.get(v);
      return m ? String(m[key]) : "?";
    });
    lines.push(`| ${label} | ${values.join(" | ")} |`);
  }

  lines.push("");

  // Technology details
  lines.push("### Technologies found");
  lines.push("");
  for (const variant of variants) {
    const m = metricsMap.get(variant);
    if (m) {
      lines.push(
        `- **${variant}**: ${m.technologiesFound.join(", ") || "(none)"}`,
      );
    }
  }
  lines.push("");

  return lines.join("\n");
}

function formatDeltaTable(
  taskName: string,
  metricsMap: ReadonlyMap<string, PlanMetrics>,
): string {
  const c0 = metricsMap.get("C0");
  const c3simple = metricsMap.get("C3-simple");
  const c3teams = metricsMap.get("C3-teams");

  if (!c0 || !c3simple || !c3teams) return "";

  const lines: string[] = [];
  lines.push(`### ${taskName} -- Delta from C0`);
  lines.push("");
  lines.push("| Metric | C3-simple vs C0 | C3-teams vs C0 | C3-teams vs C3-simple |");
  lines.push("|--------|----------------|----------------|----------------------|");

  for (const { key, label } of METRIC_LABELS) {
    const c3sD = (c3simple[key] as number) - (c0[key] as number);
    const c3tD = (c3teams[key] as number) - (c0[key] as number);
    const tVsS = (c3teams[key] as number) - (c3simple[key] as number);
    const fmt = (n: number): string => (n > 0 ? `+${n}` : String(n));
    lines.push(`| ${label} | ${fmt(c3sD)} | ${fmt(c3tD)} | ${fmt(tVsS)} |`);
  }
  lines.push("");

  return lines.join("\n");
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("Structural Metrics: Zero-LLM Plan Analysis");
  console.log("=".repeat(50));

  await mkdir(OUTPUT_DIR, { recursive: true });

  const allResults: string[] = [
    "# Structural Metrics: Bias-Free Plan Comparison",
    "",
    "Zero-LLM evaluation -- pure regex/text analysis on 6 plans.",
    "",
  ];

  for (const task of TASKS) {
    console.log(`\n--- ${task.name} ---`);

    const metricsMap = new Map<string, PlanMetrics>();
    const jsonOutput: Record<string, PlanMetrics> = {};

    for (const plan of task.plans) {
      const content = await readFile(plan.path, "utf-8");
      const metrics = computeMetrics(content);
      metricsMap.set(plan.label, metrics);
      jsonOutput[plan.variant] = metrics;

      console.log(
        `  ${plan.label}: ${metrics.words} words, ${metrics.sections} sections, ` +
          `${metrics.numberedSteps} steps, ${metrics.technologyNames} techs, ` +
          `${metrics.numericalSpecs} specs, ${metrics.acceptanceCriteria} AC, ` +
          `${metrics.phaseMarkers} phases`,
      );
    }

    // Save per-task JSON
    const jsonPath = join(OUTPUT_DIR, `${task.filePrefix}-metrics.json`);
    await writeFile(jsonPath, JSON.stringify(jsonOutput, null, 2) + "\n");
    console.log(`  Saved: ${jsonPath}`);

    // Append to comparison markdown
    allResults.push(formatTable(task.name, metricsMap));
    allResults.push(formatDeltaTable(task.name, metricsMap));
  }

  // Analysis section
  allResults.push("## Analysis");
  allResults.push("");

  // Load metrics for analysis
  const starMetrics = new Map<string, PlanMetrics>();
  const daytraderMetrics = new Map<string, PlanMetrics>();

  for (const task of TASKS) {
    const target = task.filePrefix === "star" ? starMetrics : daytraderMetrics;
    for (const plan of task.plans) {
      const content = await readFile(plan.path, "utf-8");
      target.set(plan.label, computeMetrics(content));
    }
  }

  // Check if C3-teams consistently has more steps, specs, acceptance criteria
  const analysisLines: string[] = [];

  for (const [taskName, metrics] of [
    ["STAR", starMetrics],
    ["DayTrader", daytraderMetrics],
  ] as const) {
    const c0 = metrics.get("C0");
    const c3s = metrics.get("C3-simple");
    const c3t = metrics.get("C3-teams");

    if (!c0 || !c3s || !c3t) continue;

    const teamsWins: string[] = [];
    const simpleWins: string[] = [];
    const ties: string[] = [];

    for (const { key, label } of METRIC_LABELS) {
      const tVal = c3t[key] as number;
      const sVal = c3s[key] as number;
      if (tVal > sVal) {
        teamsWins.push(`${label} (${tVal} vs ${sVal})`);
      } else if (sVal > tVal) {
        simpleWins.push(`${label} (${sVal} vs ${tVal})`);
      } else {
        ties.push(label);
      }
    }

    analysisLines.push(`### ${taskName}`);
    analysisLines.push("");
    if (teamsWins.length > 0) {
      analysisLines.push(
        `**C3-teams leads on ${teamsWins.length} metrics:** ${teamsWins.join("; ")}`,
      );
    }
    if (simpleWins.length > 0) {
      analysisLines.push(
        `**C3-simple leads on ${simpleWins.length} metrics:** ${simpleWins.join("; ")}`,
      );
    }
    if (ties.length > 0) {
      analysisLines.push(`**Tied on ${ties.length} metrics:** ${ties.join("; ")}`);
    }
    analysisLines.push("");

    // C0 vs C3 comparison
    const c3sVsC0 = METRIC_LABELS.filter(
      ({ key }) => (c3s[key] as number) > (c0[key] as number),
    ).length;
    const c3tVsC0 = METRIC_LABELS.filter(
      ({ key }) => (c3t[key] as number) > (c0[key] as number),
    ).length;
    analysisLines.push(
      `C3-simple exceeds C0 on ${c3sVsC0}/${METRIC_LABELS.length} metrics. ` +
        `C3-teams exceeds C0 on ${c3tVsC0}/${METRIC_LABELS.length} metrics.`,
    );
    analysisLines.push("");
  }

  allResults.push(...analysisLines);

  // Save comparison table
  const compPath = join(OUTPUT_DIR, "comparison-table.md");
  await writeFile(compPath, allResults.join("\n"));
  console.log(`\nComparison table saved to: ${compPath}`);

  // Print summary to stdout
  console.log("\n" + "=".repeat(60));
  console.log("SUMMARY");
  console.log("=".repeat(60));
  console.log(allResults.join("\n"));
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
