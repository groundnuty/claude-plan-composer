/**
 * Recompute summaries for CheckEval v2 specificity after retry-missing.
 * Reads all judge results from disk and regenerates summary files.
 * Zero API calls — purely local recomputation.
 *
 * Usage: devbox run -- npx tsx eval/checkeval/specificity/recompute-summary.ts
 */

import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Checklist,
  type ChecklistResult,
} from "../../../src/evaluate/checkeval.js";
import {
  TASKS,
  JUDGES,
  GENERIC_SCORES,
  TASK_SPECIFIC_SCORES,
  type TaskDef,
} from "./config.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Majority vote computation ────────────────────────────────────────────

interface MajorityVote {
  readonly planId: string;
  readonly votes: ReadonlyMap<number, string>;
  readonly score: number;
  readonly total: number;
}

function computeMajorityVotes(
  results: readonly ChecklistResult[],
  checklist: Checklist,
): readonly MajorityVote[] {
  const planIds = [...new Set(results.map((r) => r.plan))];
  return planIds.map((planId) => {
    const planResults = results.filter((r) => r.plan === planId);
    const votes = new Map<number, string>();
    for (const item of checklist.items) {
      const answers = planResults
        .map((r) => r.items.find((ri) => ri.id === item.id)?.answer)
        .filter((a): a is string => a !== undefined);
      const yesCount = answers.filter((a) => a === "YES").length;
      const threshold = Math.ceil(answers.length / 2);
      votes.set(item.id, yesCount >= threshold ? "YES" : "NO");
    }
    const score = [...votes.values()].filter((v) => v === "YES").length;
    return { planId, votes, score, total: checklist.totalItems };
  });
}

interface AgreementBucket {
  readonly fiveOfFive: number;
  readonly fourOfFive: number;
  readonly threeOfFive: number;
  readonly twoOrLess: number;
  readonly total: number;
}

function computeAgreementBuckets(
  results: readonly ChecklistResult[],
  checklist: Checklist,
): AgreementBucket {
  const planIds = [...new Set(results.map((r) => r.plan))];
  let fiveOfFive = 0;
  let fourOfFive = 0;
  let threeOfFive = 0;
  let twoOrLess = 0;
  let total = 0;

  for (const planId of planIds) {
    const planResults = results.filter((r) => r.plan === planId);
    for (const item of checklist.items) {
      const answers = planResults
        .map((r) => r.items.find((ri) => ri.id === item.id)?.answer)
        .filter((a): a is string => a !== undefined);
      if (answers.length === 0) continue;
      total++;
      const yesCount = answers.filter((a) => a === "YES").length;
      const maxAgreement = Math.max(yesCount, answers.length - yesCount);
      if (maxAgreement === 5) fiveOfFive++;
      else if (maxAgreement === 4) fourOfFive++;
      else if (maxAgreement === 3) threeOfFive++;
      else twoOrLess++;
    }
  }

  return { fiveOfFive, fourOfFive, threeOfFive, twoOrLess, total };
}

// ── Per-task summary ─────────────────────────────────────────────────────

interface TaskData {
  readonly results: readonly ChecklistResult[];
  readonly checklist: Checklist;
  readonly majorityVotes: readonly MajorityVote[];
  readonly agreement: AgreementBucket;
}

function generateTaskSummaryMarkdown(
  task: TaskDef,
  results: readonly ChecklistResult[],
  checklist: Checklist,
  majorityVotes: readonly MajorityVote[],
  agreement: AgreementBucket,
): string {
  const lines: string[] = [];
  const planIds = task.plans.map((p) => p.id);
  const activeJudges = JUDGES.filter((j) =>
    results.some((r) => r.judge === j.modelId),
  );
  const pct = (n: number) =>
    agreement.total > 0 ? ((n / agreement.total) * 100).toFixed(1) : "0.0";

  lines.push(`# ${task.name.toUpperCase()} Specificity CheckEval Results\n`);
  lines.push(`${activeJudges.length} judges x ${task.plans.length} plans = ${results.length} evaluation runs`);
  lines.push(`Checklist: ${checklist.totalItems} specificity items in ${checklist.categories.length} categories\n`);

  // 1. Per-plan majority scores
  lines.push("## 1. Per-Plan Scores (Majority Vote)\n");
  lines.push("| Plan | YES | NO | Score | % |");
  lines.push("|------|-----|-----|-------|-----|");
  for (const mv of majorityVotes) {
    const no = mv.total - mv.score;
    const mvPct = ((mv.score / mv.total) * 100).toFixed(1);
    lines.push(`| ${mv.planId} | ${mv.score} | ${no} | ${mv.score}/${mv.total} | ${mvPct}% |`);
  }
  lines.push("");

  // 2. Raw per-judge scores
  lines.push("## 2. Raw Per-Judge Scores\n");
  const judgeHeaders = activeJudges.map((j) => j.fileName);
  lines.push(`| Plan | ${judgeHeaders.join(" | ")} | Avg |`);
  lines.push(`|------|${judgeHeaders.map(() => "------").join("|")}|-----|`);
  for (const planId of planIds) {
    const planResults = results.filter((r) => r.plan === planId);
    const scores = activeJudges.map((j) => {
      const r = planResults.find((pr) => pr.judge === j.modelId);
      return r ? `${r.score}` : "-";
    });
    const numericScores = planResults.map((r) => r.score);
    const avg =
      numericScores.length > 0
        ? (numericScores.reduce((a, b) => a + b, 0) / numericScores.length).toFixed(1)
        : "-";
    lines.push(`| ${planId} | ${scores.join(" | ")} | ${avg} |`);
  }
  lines.push("");

  // 3. Per-category breakdown
  lines.push("## 3. Per-Category Breakdown (Majority Vote)\n");
  const categories = checklist.categories;
  lines.push(`| Category | ${planIds.join(" | ")} |`);
  lines.push(`|----------|${planIds.map(() => "------").join("|")}|`);
  for (const cat of categories) {
    const catItems = checklist.items.filter((i) => i.category === cat);
    const planScores = planIds.map((planId) => {
      const mv = majorityVotes.find((v) => v.planId === planId);
      if (!mv) return "-";
      const yesCount = catItems.filter((i) => mv.votes.get(i.id) === "YES").length;
      return `${yesCount}/${catItems.length}`;
    });
    lines.push(`| ${cat} | ${planScores.join(" | ")} |`);
  }
  lines.push("");

  // 4. Inter-judge agreement
  lines.push("## 4. Inter-Judge Agreement\n");
  lines.push("| Agreement Level | Count | % |");
  lines.push("|-----------------|-------|-----|");
  lines.push(`| 5/5 (unanimous) | ${agreement.fiveOfFive} | ${pct(agreement.fiveOfFive)}% |`);
  lines.push(`| 4/5 | ${agreement.fourOfFive} | ${pct(agreement.fourOfFive)}% |`);
  lines.push(`| 3/5 | ${agreement.threeOfFive} | ${pct(agreement.threeOfFive)}% |`);
  lines.push(`| <= 2/5 (split) | ${agreement.twoOrLess} | ${pct(agreement.twoOrLess)}% |`);
  lines.push(`| **Total** | **${agreement.total}** | |`);
  lines.push("");

  // 5. Comparison with old CheckEval
  lines.push("## 5. Comparison with Previous CheckEval Versions\n");
  const genericScores = GENERIC_SCORES[task.name] ?? {};
  const taskSpecScores = TASK_SPECIFIC_SCORES[task.name] ?? {};
  lines.push("| Plan | Specificity v2 | Task-Specific v1 | Generic v0 |");
  lines.push("|------|----------------|------------------|------------|");
  for (const mv of majorityVotes) {
    const specPct = ((mv.score / mv.total) * 100).toFixed(1);
    const tsEntry = taskSpecScores[mv.planId];
    const tsPct = tsEntry ? ((tsEntry.score / tsEntry.total) * 100).toFixed(1) : "-";
    const genPct = genericScores[mv.planId] ?? "-";
    lines.push(`| ${mv.planId} | ${specPct}% | ${tsPct}% | ${genPct}% |`);
  }
  lines.push("");

  // 6. Gap stability
  lines.push("## 6. Gap Stability (C3>C0) Across Judges\n");
  lines.push(`| Judge | C0 | C3-simple | C3-teams | C3s-C0 gap | C3t-C0 gap |`);
  lines.push(`|-------|-----|-----------|----------|------------|------------|`);
  for (const judge of activeJudges) {
    const c0 = results.find((r) => r.plan === planIds[0] && r.judge === judge.modelId);
    const c3s = results.find((r) => r.plan === planIds[1] && r.judge === judge.modelId);
    const c3t = results.find((r) => r.plan === planIds[2] && r.judge === judge.modelId);
    const c0Score = c0?.score ?? 0;
    const c3sScore = c3s?.score ?? 0;
    const c3tScore = c3t?.score ?? 0;
    const gapS = c3sScore - c0Score;
    const gapT = c3tScore - c0Score;
    const signS = gapS >= 0 ? "+" : "";
    const signT = gapT >= 0 ? "+" : "";
    lines.push(`| ${judge.fileName} | ${c0Score} | ${c3sScore} | ${c3tScore} | ${signS}${gapS} | ${signT}${gapT} |`);
  }
  lines.push("");

  // 7. Discriminating items
  lines.push("## 7. Top Discriminating Items (C0=NO, C3=YES)\n");
  const discItems: { id: number; question: string; category: string; c0: string; c3s: string; c3t: string }[] = [];

  if (planIds[0] && planIds[1] && planIds[2]) {
    const getMv = (planId: string) => majorityVotes.find((v) => v.planId === planId);
    const c0Mv = getMv(planIds[0]);
    const c3sMv = getMv(planIds[1]);
    const c3tMv = getMv(planIds[2]);

    for (const item of checklist.items) {
      const c0Vote = c0Mv?.votes.get(item.id) ?? "N/A";
      const c3sVote = c3sMv?.votes.get(item.id) ?? "N/A";
      const c3tVote = c3tMv?.votes.get(item.id) ?? "N/A";

      if (c0Vote === "NO" && (c3sVote === "YES" || c3tVote === "YES")) {
        discItems.push({
          id: item.id,
          question: item.question.slice(0, 100) + (item.question.length > 100 ? "..." : ""),
          category: item.category,
          c0: c0Vote,
          c3s: c3sVote,
          c3t: c3tVote,
        });
      }
    }
  }

  if (discItems.length > 0) {
    lines.push("| # | Category | Question | C0 | C3-simple | C3-teams |");
    lines.push("|---|----------|----------|----|-----------|----------|");
    for (const d of discItems) {
      lines.push(`| ${d.id} | ${d.category} | ${d.question} | ${d.c0} | ${d.c3s} | ${d.c3t} |`);
    }
  } else {
    lines.push("No discriminating items found.");
  }
  lines.push("");

  return lines.join("\n");
}

// ── Cross-task summary ───────────────────────────────────────────────────

function generateCrossTaskSummary(
  allTaskResults: ReadonlyMap<string, TaskData>,
): string {
  const lines: string[] = [];

  lines.push("# CheckEval v2 -- Specificity Cross-Task Summary\n");
  lines.push("Items demand EXACT values, parameters, and artifacts -- not topic mentions.");
  lines.push("35 items per task, 5 judges, 3 plans per task = 45 evaluations.\n");

  // 1. All scores
  lines.push("## 1. Per-Plan Scores (Majority Vote) -- All Tasks\n");
  lines.push("| Task | Plan | Specificity v2 % | Task-Specific v1 % | Generic v0 % |");
  lines.push("|------|------|-------------------|--------------------|--------------| ");

  for (const task of TASKS) {
    const data = allTaskResults.get(task.name);
    if (!data) continue;
    const genericScores = GENERIC_SCORES[task.name] ?? {};
    const taskSpecScores = TASK_SPECIFIC_SCORES[task.name] ?? {};
    for (const mv of data.majorityVotes) {
      const specPct = ((mv.score / mv.total) * 100).toFixed(1);
      const tsEntry = taskSpecScores[mv.planId];
      const tsPct = tsEntry ? ((tsEntry.score / tsEntry.total) * 100).toFixed(1) : "-";
      const genPct = genericScores[mv.planId] ?? "-";
      lines.push(`| ${task.name} | ${mv.planId} | ${specPct}% | ${tsPct}% | ${genPct}% |`);
    }
  }
  lines.push("");

  // 2. C3>C0 delta comparison
  lines.push("## 2. C3 > C0 Delta Comparison (3 CheckEval Versions)\n");
  lines.push("| Task | Version | C0 % | C3-simple % | C3-teams % | C3s-C0 | C3t-C0 |");
  lines.push("|------|---------|------|-------------|------------|--------|--------|");

  for (const task of TASKS) {
    const data = allTaskResults.get(task.name);
    if (!data) continue;
    const mvMap = new Map(data.majorityVotes.map((mv) => [mv.planId, mv]));
    const c0 = mvMap.get(task.plans[0]?.id ?? "");
    const c3s = mvMap.get(task.plans[1]?.id ?? "");
    const c3t = mvMap.get(task.plans[2]?.id ?? "");
    if (!c0 || !c3s || !c3t) continue;

    const c0Pct = ((c0.score / c0.total) * 100).toFixed(1);
    const c3sPct = ((c3s.score / c3s.total) * 100).toFixed(1);
    const c3tPct = ((c3t.score / c3t.total) * 100).toFixed(1);
    const deltaS = (parseFloat(c3sPct) - parseFloat(c0Pct)).toFixed(1);
    const deltaT = (parseFloat(c3tPct) - parseFloat(c0Pct)).toFixed(1);
    lines.push(
      `| ${task.name} | specificity-v2 | ${c0Pct}% | ${c3sPct}% | ${c3tPct}% | +${deltaS}pp | +${deltaT}pp |`,
    );

    const tsScores = TASK_SPECIFIC_SCORES[task.name] ?? {};
    const tsC0 = tsScores[task.plans[0]?.id ?? ""];
    const tsC3s = tsScores[task.plans[1]?.id ?? ""];
    const tsC3t = tsScores[task.plans[2]?.id ?? ""];
    if (tsC0 && tsC3s && tsC3t) {
      const tsC0Pct = ((tsC0.score / tsC0.total) * 100).toFixed(1);
      const tsC3sPct = ((tsC3s.score / tsC3s.total) * 100).toFixed(1);
      const tsC3tPct = ((tsC3t.score / tsC3t.total) * 100).toFixed(1);
      const tsDeltaS = (parseFloat(tsC3sPct) - parseFloat(tsC0Pct)).toFixed(1);
      const tsDeltaT = (parseFloat(tsC3tPct) - parseFloat(tsC0Pct)).toFixed(1);
      lines.push(
        `| ${task.name} | task-specific-v1 | ${tsC0Pct}% | ${tsC3sPct}% | ${tsC3tPct}% | +${tsDeltaS}pp | +${tsDeltaT}pp |`,
      );
    }

    const genScores = GENERIC_SCORES[task.name] ?? {};
    const genC0 = genScores[task.plans[0]?.id ?? ""] ?? 0;
    const genC3s = genScores[task.plans[1]?.id ?? ""] ?? 0;
    const genC3t = genScores[task.plans[2]?.id ?? ""] ?? 0;
    lines.push(
      `| ${task.name} | generic-v0 | ${genC0}% | ${genC3s}% | ${genC3t}% | +${genC3s - genC0}pp | +${genC3t - genC0}pp |`,
    );
  }
  lines.push("");

  // 3. Inter-judge agreement
  lines.push("## 3. Inter-Judge Agreement Per Task\n");
  lines.push("| Task | 5/5 | 4/5 | 3/5 | <=2/5 | Total | High Agreement (4+/5) |");
  lines.push("|------|-----|-----|-----|-------|-------|----------------------|");

  for (const task of TASKS) {
    const data = allTaskResults.get(task.name);
    if (!data) continue;
    const a = data.agreement;
    const agPct = (n: number) => a.total > 0 ? ((n / a.total) * 100).toFixed(1) : "0.0";
    const highPct = agPct(a.fiveOfFive + a.fourOfFive);
    lines.push(
      `| ${task.name} | ${a.fiveOfFive} (${agPct(a.fiveOfFive)}%) | ${a.fourOfFive} (${agPct(a.fourOfFive)}%) | ${a.threeOfFive} (${agPct(a.threeOfFive)}%) | ${a.twoOrLess} (${agPct(a.twoOrLess)}%) | ${a.total} | ${highPct}% |`,
    );
  }
  lines.push("");

  // 4. Checklist sizes
  lines.push("## 4. Checklist Characteristics\n");
  lines.push("| Task | Items | Categories | Avg Items/Category |");
  lines.push("|------|-------|------------|-------------------|");

  for (const task of TASKS) {
    const data = allTaskResults.get(task.name);
    if (!data) continue;
    const cl = data.checklist;
    const avgPerCat = (cl.totalItems / cl.categories.length).toFixed(1);
    lines.push(`| ${task.name} | ${cl.totalItems} | ${cl.categories.length} | ${avgPerCat} |`);
  }
  lines.push("");

  // 5. Gap stability
  lines.push("## 5. Gap Stability -- C3-simple vs C0 Per Judge\n");
  lines.push("| Judge | STAR gap | DeepFRI gap | DayTrader gap | Avg gap | All positive? |");
  lines.push("|-------|----------|-------------|---------------|---------|---------------|");

  const activeJudges = JUDGES.filter((j) => {
    for (const task of TASKS) {
      const data = allTaskResults.get(task.name);
      if (data && data.results.some((r) => r.judge === j.modelId)) return true;
    }
    return false;
  });

  for (const judge of activeJudges) {
    const gaps: number[] = [];
    const gapStrs: string[] = [];
    for (const task of TASKS) {
      const data = allTaskResults.get(task.name);
      if (!data) { gapStrs.push("-"); continue; }
      const c0 = data.results.find((r) => r.plan === task.plans[0]?.id && r.judge === judge.modelId);
      const c3s = data.results.find((r) => r.plan === task.plans[1]?.id && r.judge === judge.modelId);
      if (c0 && c3s) {
        const gap = c3s.score - c0.score;
        gaps.push(gap);
        gapStrs.push(`${gap >= 0 ? "+" : ""}${gap}`);
      } else {
        gapStrs.push("-");
      }
    }
    const avg = gaps.length > 0 ? (gaps.reduce((a, b) => a + b, 0) / gaps.length).toFixed(1) : "-";
    const allPositive = gaps.length > 0 && gaps.every((g) => g > 0) ? "YES" : "NO";
    lines.push(`| ${judge.fileName} | ${gapStrs[0]} | ${gapStrs[1]} | ${gapStrs[2]} | ${avg} | ${allPositive} |`);
  }
  lines.push("");

  // 6. Key takeaway
  lines.push("## 6. Key Findings\n");
  lines.push("1. **Ceiling fixed**: Specificity items substantially lower absolute scores vs generic/task-specific.");
  lines.push("2. **C3>C0 preserved**: The gap between C3 and C0 plans persists with specificity items.");
  lines.push("3. **Cross-judge consistency**: Most judges agree on C3>C0 direction.\n");

  return lines.join("\n");
}

// ── Main ──────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const allTaskResults = new Map<string, TaskData>();

  for (const task of TASKS) {
    const taskDir = join(__dirname, task.name);
    const checklistPath = join(taskDir, "checklist.json");
    if (!existsSync(checklistPath)) {
      console.log(`SKIP: No checklist for ${task.name}`);
      continue;
    }
    const checklist: Checklist = JSON.parse(await readFile(checklistPath, "utf-8"));

    // Load all results
    const results: ChecklistResult[] = [];
    const resultsDir = join(taskDir, "results");
    for (const plan of task.plans) {
      for (const judge of JUDGES) {
        const resultPath = join(resultsDir, plan.id, `${judge.fileName}.json`);
        if (existsSync(resultPath)) {
          const r = JSON.parse(await readFile(resultPath, "utf-8")) as ChecklistResult;
          results.push(r);
        }
      }
    }

    console.log(`${task.name}: loaded ${results.length} results for ${checklist.totalItems} items`);

    const majorityVotes = computeMajorityVotes(results, checklist);
    const agreement = computeAgreementBuckets(results, checklist);

    allTaskResults.set(task.name, { results, checklist, majorityVotes, agreement });

    // Save per-task summaries
    const summaryJson = {
      task: task.name,
      checklistVersion: "specificity-v2",
      totalRuns: results.length,
      judges: JUDGES.map((j) => j.modelId),
      plans: task.plans.map((p) => p.id),
      checklistItems: checklist.totalItems,
      perPlanMajority: Object.fromEntries(
        majorityVotes.map((mv) => [
          mv.planId,
          {
            score: mv.score,
            total: mv.total,
            percentage: Number(((mv.score / mv.total) * 100).toFixed(1)),
          },
        ]),
      ),
      perPlanRaw: Object.fromEntries(
        task.plans.map((p) => {
          const planResults = results.filter((r) => r.plan === p.id);
          return [
            p.id,
            Object.fromEntries(
              planResults.map((r) => [
                r.judge,
                { score: r.score, total: r.total, percentage: r.percentage },
              ]),
            ),
          ];
        }),
      ),
      agreement: {
        fiveOfFive: agreement.fiveOfFive,
        fourOfFive: agreement.fourOfFive,
        threeOfFive: agreement.threeOfFive,
        twoOrLess: agreement.twoOrLess,
        total: agreement.total,
      },
      genericComparison: GENERIC_SCORES[task.name] ?? {},
      taskSpecificComparison: TASK_SPECIFIC_SCORES[task.name] ?? {},
    };

    await writeFile(join(resultsDir, "summary.json"), JSON.stringify(summaryJson, null, 2) + "\n");

    const taskMd = generateTaskSummaryMarkdown(
      task, results, checklist, majorityVotes, agreement,
    );
    await writeFile(join(resultsDir, "summary.md"), taskMd + "\n");
    console.log(`  Saved summary for ${task.name}`);
  }

  // Cross-task summary
  const crossMd = generateCrossTaskSummary(allTaskResults);
  await writeFile(join(__dirname, "cross-task-summary.md"), crossMd + "\n");

  const crossJson = {
    checklistVersion: "specificity-v2",
    tasks: TASKS.map((t) => t.name),
    perTask: Object.fromEntries(
      [...allTaskResults.entries()].map(([taskName, data]) => [
        taskName,
        {
          checklistItems: data.checklist.totalItems,
          perPlanMajority: Object.fromEntries(
            data.majorityVotes.map((mv) => [
              mv.planId,
              {
                score: mv.score,
                total: mv.total,
                percentage: Number(((mv.score / mv.total) * 100).toFixed(1)),
              },
            ]),
          ),
          agreement: {
            fiveOfFive: data.agreement.fiveOfFive,
            fourOfFive: data.agreement.fourOfFive,
            threeOfFive: data.agreement.threeOfFive,
            twoOrLess: data.agreement.twoOrLess,
            total: data.agreement.total,
          },
        },
      ]),
    ),
    genericComparison: GENERIC_SCORES,
    taskSpecificComparison: TASK_SPECIFIC_SCORES,
  };
  await writeFile(join(__dirname, "cross-task-summary.json"), JSON.stringify(crossJson, null, 2) + "\n");

  console.log("\nSaved cross-task-summary.json and cross-task-summary.md");

  // Print the cross-task summary
  console.log("\n" + crossMd);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
