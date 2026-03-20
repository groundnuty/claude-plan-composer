import { readFile, writeFile } from "node:fs/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

async function runExecution(sectionPath: string, outputDir: string, label: string) {
  const section = await readFile(sectionPath, "utf-8");

  const prompt = `You are implementing a bioinformatics pipeline component. Follow this specification EXACTLY.
Produce a working Python script that downloads SRA data and converts it to FASTQ format.

The specification:
---
${section}
---

Requirements:
1. Produce a complete, runnable Python script (download_and_convert.py)
2. Include all steps mentioned in the specification
3. Add error handling as specified (retries, timeouts, failure logging)
4. Include a CLI interface (argparse) that accepts SRA accession IDs
5. When the specification is ambiguous, note your assumption in a comment
6. Do NOT add features not mentioned in the specification

After writing the code, run: python3 -m py_compile download_and_convert.py`;

  const messages: unknown[] = [];

  for await (const msg of query({
    prompt,
    options: {
      model: "sonnet",
      maxTurns: 30,
      tools: ["Read", "Write", "Bash", "Glob"],
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      cwd: outputDir,
      persistSession: false,
      settingSources: [],
      env: { ...process.env, CLAUDECODE: "" },
    },
  })) {
    messages.push(msg);
  }

  // Extract result
  const resultMsg = messages.find((m: unknown) => (m as Record<string, unknown>).type === "result") as
    | Record<string, unknown>
    | undefined;

  // Save session summary
  const numTurns = resultMsg?.num_turns ?? "?";
  const totalCost = typeof resultMsg?.total_cost_usd === "number"
    ? (resultMsg.total_cost_usd as number).toFixed(4)
    : "?";
  const stopReason = resultMsg?.stop_reason ?? "?";

  await writeFile(
    join(outputDir, "session-log.md"),
    `# ${label} Execution Session\n\nTurns: ${numTurns}\nCost: $${totalCost}\nStop reason: ${stopReason}\n`,
  );

  return resultMsg;
}

async function collectMetrics(dir: string): Promise<Record<string, unknown>> {
  // Safe metric collection using hardcoded commands only (no user input).
  // Using execFileSync would be cleaner but these are all static grep/wc commands.
  const { execSync } = await import("node:child_process");
  const run = (cmd: string) => {
    try {
      return execSync(cmd, { cwd: dir, encoding: "utf-8" }).trim();
    } catch {
      return "";
    }
  };

  const scriptExists = run("ls download_and_convert.py 2>/dev/null") !== "";

  return {
    scriptExists,
    compiles: run("python3 -m py_compile download_and_convert.py 2>&1; echo $?").endsWith("0"),
    linesOfCode: parseInt(run("wc -l < download_and_convert.py 2>/dev/null") || "0"),
    functions: parseInt(run("grep -c 'def ' download_and_convert.py 2>/dev/null") || "0"),
    errorHandling: parseInt(run("grep -c 'try:\\|except' download_and_convert.py 2>/dev/null") || "0"),
    retryMechanisms: parseInt(
      run("grep -ci 'retry\\|retries\\|attempt' download_and_convert.py 2>/dev/null") || "0",
    ),
    timeoutHandling: parseInt(run("grep -ci 'timeout' download_and_convert.py 2>/dev/null") || "0"),
    cliArguments: parseInt(run("grep -c 'add_argument' download_and_convert.py 2>/dev/null") || "0"),
    assumptionComments: parseInt(
      run("grep -ci '# assumption\\|# note:\\|# todo' download_and_convert.py 2>/dev/null") || "0",
    ),
    qualityFiltering:
      run("grep -ci 'quality\\|filter\\|validate' download_and_convert.py 2>/dev/null") !== "0",
    parallelDownload:
      run("grep -ci 'parallel\\|concurrent\\|thread\\|pool\\|async' download_and_convert.py 2>/dev/null") !==
      "0",
    filesProduced: parseInt(run("ls *.py 2>/dev/null | wc -l") || "0"),
  };
}

async function main() {
  console.log("=== C0 Execution ===");
  const c0Result = await runExecution(
    join(__dirname, "sections/c0-download-section.md"),
    join(__dirname, "c0-execution"),
    "C0",
  );
  const c0Cost =
    typeof c0Result?.total_cost_usd === "number"
      ? (c0Result.total_cost_usd as number).toFixed(4)
      : "?";
  console.log(`C0: ${c0Result?.num_turns} turns, $${c0Cost}`);

  console.log("\n=== C3 Execution ===");
  const c3Result = await runExecution(
    join(__dirname, "sections/c3-download-section.md"),
    join(__dirname, "c3-execution"),
    "C3",
  );
  const c3Cost =
    typeof c3Result?.total_cost_usd === "number"
      ? (c3Result.total_cost_usd as number).toFixed(4)
      : "?";
  console.log(`C3: ${c3Result?.num_turns} turns, $${c3Cost}`);

  // Collect metrics
  const c0Metrics = await collectMetrics(join(__dirname, "c0-execution"));
  const c3Metrics = await collectMetrics(join(__dirname, "c3-execution"));

  await writeFile(join(__dirname, "c0-execution/metrics.json"), JSON.stringify(c0Metrics, null, 2));
  await writeFile(join(__dirname, "c3-execution/metrics.json"), JSON.stringify(c3Metrics, null, 2));

  // Comparison
  const comparison = `# Plan-as-Prompt: C0 vs C3 Download Section

| Metric | C0 | C3 |
|--------|-----|-----|
| Script compiles | ${c0Metrics.compiles} | ${c3Metrics.compiles} |
| Lines of code | ${c0Metrics.linesOfCode} | ${c3Metrics.linesOfCode} |
| Functions | ${c0Metrics.functions} | ${c3Metrics.functions} |
| Error handling blocks | ${c0Metrics.errorHandling} | ${c3Metrics.errorHandling} |
| Retry mechanisms | ${c0Metrics.retryMechanisms} | ${c3Metrics.retryMechanisms} |
| Timeout handling | ${c0Metrics.timeoutHandling} | ${c3Metrics.timeoutHandling} |
| CLI arguments | ${c0Metrics.cliArguments} | ${c3Metrics.cliArguments} |
| Assumption comments | ${c0Metrics.assumptionComments} | ${c3Metrics.assumptionComments} |
| Quality filtering | ${c0Metrics.qualityFiltering} | ${c3Metrics.qualityFiltering} |
| Parallel download | ${c0Metrics.parallelDownload} | ${c3Metrics.parallelDownload} |
| Files produced | ${c0Metrics.filesProduced} | ${c3Metrics.filesProduced} |
`;

  await writeFile(join(__dirname, "results/comparison.md"), comparison);
  console.log("\n" + comparison);
}

main().catch(console.error);
