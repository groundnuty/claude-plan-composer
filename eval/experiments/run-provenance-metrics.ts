/**
 * Provenance marker counting — mechanical, zero LLM.
 *
 * Counts provenance, reasoning, and decision markers across 6 plans
 * using regex pattern matching. No API calls needed.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Plans to analyze
// ---------------------------------------------------------------------------
interface PlanSpec {
  readonly name: string;
  readonly label: string;
  readonly path: string;
}

const PLANS: readonly PlanSpec[] = [
  {
    name: "star-c0-opus",
    label: "STAR C0",
    path: "star-pipeline-opus/results/c0/plan-baseline.md",
  },
  {
    name: "star-c3-simple-opus",
    label: "STAR C3-simple",
    path: "star-pipeline-opus/results/c3/merged-plan.md",
  },
  {
    name: "star-c3-teams-opus",
    label: "STAR C3-teams",
    path: "star-pipeline-opus/results/c3-teams/merged-plan.md",
  },
  {
    name: "daytrader-c0-sonnet",
    label: "DayTrader C0",
    path: "daytrader/results/c0/plan-baseline.md",
  },
  {
    name: "daytrader-c3-simple-sonnet",
    label: "DayTrader C3-simple",
    path: "daytrader/results/c3/merged-plan.md",
  },
  {
    name: "daytrader-c3-teams-sonnet",
    label: "DayTrader C3-teams",
    path: "daytrader/results/c3-teams/merged-plan.md",
  },
] as const;

// ---------------------------------------------------------------------------
// Marker categories
// ---------------------------------------------------------------------------
interface MarkerCategory {
  readonly name: string;
  readonly patterns: readonly RegExp[];
}

const PROVENANCE_MARKERS: MarkerCategory = {
  name: "provenance",
  patterns: [
    /based on the .* analysis/gi,
    /from the .* perspective/gi,
    /the .* lens/gi,
    /\[Source: .*\]/gi,
    /the .* advocate/gi,
    /drawing from/gi,
    /as identified by/gi,
    /the .* variant/gi,
  ],
};

const REASONING_MARKERS: MarkerCategory = {
  name: "reasoning",
  patterns: [
    /because/gi,
    /therefore/gi,
    /in contrast to/gi,
    /the trade-off between/gi,
    /we chose .* over/gi,
    /this was resolved by/gi,
    /the rationale/gi,
    /this approach was selected/gi,
  ],
};

const DECISION_MARKERS: MarkerCategory = {
  name: "decision",
  patterns: [
    /decision:/gi,
    /rationale:/gi,
    /trade-off:/gi,
    /chosen approach:/gi,
    /rejected alternative:/gi,
    /architecture decision/gi,
  ],
};

const ALL_CATEGORIES: readonly MarkerCategory[] = [
  PROVENANCE_MARKERS,
  REASONING_MARKERS,
  DECISION_MARKERS,
];

// ---------------------------------------------------------------------------
// Counting
// ---------------------------------------------------------------------------
function countMatches(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

function countCategory(text: string, category: MarkerCategory): number {
  return category.patterns.reduce(
    (sum, pattern) => sum + countMatches(text, pattern),
    0,
  );
}

function countWords(text: string): number {
  return text.split(/\s+/).filter((w) => w.length > 0).length;
}

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------
interface PlanResult {
  readonly name: string;
  readonly label: string;
  readonly path: string;
  readonly provenance_markers: number;
  readonly reasoning_markers: number;
  readonly decision_markers: number;
  readonly total_markers: number;
  readonly word_count: number;
  readonly markers_per_1000_words: number;
}

interface AnalysisResults {
  readonly plans: readonly PlanResult[];
}

// ---------------------------------------------------------------------------
// Analyze a single plan
// ---------------------------------------------------------------------------
async function analyzePlan(spec: PlanSpec): Promise<PlanResult> {
  const fullPath = join(__dirname, spec.path);
  const text = await readFile(fullPath, "utf-8");
  const wordCount = countWords(text);

  const provenance = countCategory(text, PROVENANCE_MARKERS);
  const reasoning = countCategory(text, REASONING_MARKERS);
  const decision = countCategory(text, DECISION_MARKERS);
  const total = provenance + reasoning + decision;
  const per1000 = wordCount > 0 ? (total / wordCount) * 1000 : 0;

  return {
    name: spec.name,
    label: spec.label,
    path: spec.path,
    provenance_markers: provenance,
    reasoning_markers: reasoning,
    decision_markers: decision,
    total_markers: total,
    word_count: wordCount,
    markers_per_1000_words: Math.round(per1000 * 100) / 100,
  };
}

// ---------------------------------------------------------------------------
// Output formatting
// ---------------------------------------------------------------------------
function buildMarkdownTable(results: readonly PlanResult[]): string {
  const header = [
    "| Plan | Provenance | Reasoning | Decision | Total | Words | Per 1000 words |",
    "|------|-----------|-----------|----------|-------|-------|---------------|",
  ];

  const rows = results.map(
    (r) =>
      `| ${r.label} | ${r.provenance_markers} | ${r.reasoning_markers} | ${r.decision_markers} | ${r.total_markers} | ${r.word_count} | ${r.markers_per_1000_words} |`,
  );

  return [...header, ...rows].join("\n");
}

function buildAnalysisSection(results: readonly PlanResult[]): string {
  const lines: string[] = [];

  // Group by task
  const starResults = results.filter((r) => r.name.startsWith("star-"));
  const daytraderResults = results.filter((r) =>
    r.name.startsWith("daytrader-"),
  );

  for (const [task, group] of [
    ["STAR (Opus)", starResults],
    ["DayTrader (Sonnet)", daytraderResults],
  ] as const) {
    const c0 = group.find((r) => r.name.includes("-c0-"));
    const c3simple = group.find(
      (r) => r.name.includes("-c3-simple-"),
    );
    const c3teams = group.find(
      (r) => r.name.includes("-c3-teams-"),
    );

    if (!c0 || !c3simple || !c3teams) continue;

    lines.push(`### ${task}`);
    lines.push("");
    lines.push(
      `- **C0 baseline**: ${c0.total_markers} total markers (${c0.markers_per_1000_words}/1000w)`,
    );
    lines.push(
      `- **C3-simple**: ${c3simple.total_markers} total markers (${c3simple.markers_per_1000_words}/1000w)`,
    );
    lines.push(
      `- **C3-teams**: ${c3teams.total_markers} total markers (${c3teams.markers_per_1000_words}/1000w)`,
    );
    lines.push("");

    const simpleVsC0 = c3simple.total_markers - c0.total_markers;
    const teamsVsC0 = c3teams.total_markers - c0.total_markers;
    const teamsVsSimple = c3teams.total_markers - c3simple.total_markers;

    lines.push(
      `- C3-simple vs C0: ${simpleVsC0 >= 0 ? "+" : ""}${simpleVsC0} markers`,
    );
    lines.push(
      `- C3-teams vs C0: ${teamsVsC0 >= 0 ? "+" : ""}${teamsVsC0} markers`,
    );
    lines.push(
      `- C3-teams vs C3-simple: ${teamsVsSimple >= 0 ? "+" : ""}${teamsVsSimple} markers`,
    );

    // Density comparison
    const simpleDensityVsC0 =
      Math.round((c3simple.markers_per_1000_words - c0.markers_per_1000_words) * 100) / 100;
    const teamsDensityVsC0 =
      Math.round((c3teams.markers_per_1000_words - c0.markers_per_1000_words) * 100) / 100;
    const teamsDensityVsSimple =
      Math.round((c3teams.markers_per_1000_words - c3simple.markers_per_1000_words) * 100) / 100;

    lines.push("");
    lines.push("Density (per 1000 words, normalizes for length):");
    lines.push(
      `- C3-simple vs C0: ${simpleDensityVsC0 >= 0 ? "+" : ""}${simpleDensityVsC0}/1000w`,
    );
    lines.push(
      `- C3-teams vs C0: ${teamsDensityVsC0 >= 0 ? "+" : ""}${teamsDensityVsC0}/1000w`,
    );
    lines.push(
      `- C3-teams vs C3-simple: ${teamsDensityVsSimple >= 0 ? "+" : ""}${teamsDensityVsSimple}/1000w`,
    );
    lines.push("");
  }

  // Provenance-specific comparison
  lines.push("### Provenance markers specifically");
  lines.push("");
  for (const [task, group] of [
    ["STAR", starResults],
    ["DayTrader", daytraderResults],
  ] as const) {
    const c0 = group.find((r) => r.name.includes("-c0-"));
    const c3simple = group.find((r) => r.name.includes("-c3-simple-"));
    const c3teams = group.find((r) => r.name.includes("-c3-teams-"));
    if (!c0 || !c3simple || !c3teams) continue;
    lines.push(
      `- ${task}: C0=${c0.provenance_markers}, C3-simple=${c3simple.provenance_markers}, C3-teams=${c3teams.provenance_markers}`,
    );
  }
  lines.push("");

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  const results = await Promise.all(PLANS.map(analyzePlan));

  const analysisResults: AnalysisResults = { plans: results };

  // Write JSON
  const outDir = join(__dirname, "provenance-metrics");
  await mkdir(outDir, { recursive: true });

  const jsonPath = join(outDir, "results.json");
  await writeFile(jsonPath, JSON.stringify(analysisResults, null, 2) + "\n");

  // Build markdown
  const table = buildMarkdownTable(results);
  const analysis = buildAnalysisSection(results);

  const markdown = [
    "# Provenance Marker Analysis",
    "",
    "Mechanical regex-based counting of provenance, reasoning, and decision markers.",
    "Zero LLM involvement.",
    "",
    "## Results",
    "",
    table,
    "",
    "## Analysis",
    "",
    analysis,
  ].join("\n");

  const mdPath = join(outDir, "comparison-table.md");
  await writeFile(mdPath, markdown);

  // Print to console
  console.log(markdown);
}

main().catch((err) => {
  console.error("Failed:", err);
  process.exit(1);
});
