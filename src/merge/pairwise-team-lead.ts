import type { PlanSet } from "../types/plan.js";
import type { MergeConfig } from "../types/config.js";
import type { EvalResult } from "../types/evaluation.js";
import {
  formatEvalSummary,
  buildRefinementPhase,
  resolveDebateRounds,
  buildAdvocatePeerAwareness,
} from "./prompt-builder.js";

/** Format dimension list for prompts */
function formatDimensions(config: MergeConfig): string {
  return config.dimensions
    .map((d) =>
      typeof d === "string" ? `- ${d}` : `- ${d.name} (weight: ${d.weight})`,
    )
    .join("\n");
}

/** Format constitution rules */
function formatConstitution(config: MergeConfig): string {
  return config.constitution.map((r, i) => `${i + 1}. ${r}`).join("\n");
}

/** Build weight instructions (conditional on whether dimensions have weights) */
function buildWeightInstructions(config: MergeConfig): string {
  const hasWeights = config.dimensions.some((d) => typeof d !== "string");
  if (!hasWeights) return "";

  return `\nApply dimension weights when scoring: ${JSON.stringify(
    Object.fromEntries(
      config.dimensions.map((d) =>
        typeof d === "string" ? [d, "equal"] : [d.name, d.weight],
      ),
    ),
  )}. A win in a weighted dimension earns its weight as score. Unweighted dimensions share the remaining weight equally.\n`;
}

/**
 * Generate sequential pairwise pairs: plan-1 vs plan-2 -> winner vs plan-3 -> winner vs plan-4
 * Returns N-1 pair descriptions for a tournament bracket.
 */
function generateTournamentPairs(
  names: readonly string[],
): readonly { readonly pair: number; readonly left: string; readonly right: string }[] {
  if (names.length < 2) return [];

  const pairs: { readonly pair: number; readonly left: string; readonly right: string }[] = [];
  const firstName = names[0] ?? "";
  for (let i = 1; i < names.length; i++) {
    const rightName = names[i] ?? "";
    pairs.push({
      pair: i,
      left: i === 1 ? firstName : `winner of Pair ${i - 1}`,
      right: rightName,
    });
  }
  return pairs;
}

/** Build per-pair debate instructions for the tournament */
function buildPairDebateInstructions(
  debateRounds: number,
  config: MergeConfig,
  peerDebate: boolean,
): string {
  const dimensionList = formatDimensions(config);
  const lines: string[] = [
    `Each pairwise comparison uses a ${debateRounds}-round debate:`,
    ``,
    `**Round 1: PRESENTATION**`,
    `Both advocates present their plan's strengths and weaknesses.`,
    `Each advocate must identify at least 2 weaknesses in their OWN plan`,
    `and at least 2 strengths in the COMPETING plan.`,
    `Wait for BOTH advocates to respond before proceeding.`,
  ];

  for (let r = 2; r < debateRounds; r++) {
    const dimIndex = (r - 2) % config.dimensions.length;
    const dim = config.dimensions[dimIndex] ?? "general";
    const dimName = typeof dim === "string" ? dim : dim.name;
    const peerLines = peerDebate
      ? [
          ``,
          `After both advocates present, instruct them to debate directly:`,
          `"Advocate A and Advocate B: use SendMessage to challenge each other's positions.`,
          ` Each of you must send at least 2 messages directly to the other advocate.`,
          ` Cite specific content from your plan. The lead will read your exchange."`,
          ``,
          `Wait for the peer exchange to complete before moving to the next round.`,
        ]
      : [];
    lines.push(
      ``,
      `**Round ${r}: CHALLENGE -- ${dimName}**`,
      `Cross-examine on this dimension. Classify disagreements as:`,
      `GENUINE TRADE-OFF / COMPLEMENTARY / ARBITRARY DIVERGENCE.`,
      ...peerLines,
      `Wait for BOTH advocates to respond before proceeding.`,
    );
  }

  lines.push(
    ``,
    `**Round ${debateRounds}: FINAL POSITIONS**`,
    `Each advocate states their final position. The lead picks the winner`,
    `per dimension and overall.`,
    ``,
    `Evaluate across these dimensions:`,
    dimensionList,
    ``,
    `Wait for BOTH advocates to respond before proceeding.`,
  );

  return lines.join("\n");
}

/** Build eval_passes instructions for repeated comparisons with consensus */
function buildEvalPassesInstructions(config: MergeConfig): string {
  if (config.evalPasses <= 1) return "";

  return `
## Repeated Evaluation (eval_passes=${config.evalPasses})

For each pairwise comparison, repeat the debate ${config.evalPasses} times.
For each pass: shut down the current advocates (shutdown_request), create fresh ones.
Do NOT use TeamDelete between passes.
After all passes, determine the winner per dimension using ${config.evalConsensus} vote:
- If ${config.evalConsensus} === "majority": the plan that wins the most passes wins the dimension
- If ${config.evalConsensus} === "median": take the median score across passes
- If ${config.evalConsensus} === "min": the plan must win ALL passes to win the dimension

Record the per-pass results before declaring the final winner for each pair.
`;
}

/**
 * Build pairwise team lead prompt for agent-teams merge.
 *
 * Tournament-style: N-1 focused 2-advocate comparisons.
 * Each pair uses multi-round debate with debateRounds rounds.
 */
export function buildPairwiseTeamLeadPrompt(
  plans: PlanSet,
  config: MergeConfig,
  mergePlanPath: string,
  evalResult?: EvalResult,
): string {
  const names = plans.plans.map((p) => p.variant.name);
  const constitutionRules = formatConstitution(config);
  const evalSummary = evalResult ? formatEvalSummary(evalResult) : "";
  const debateRounds = resolveDebateRounds(config);
  const peerDebateEnabled = config.peerDebate;
  const pairs = generateTournamentPairs(names);
  const pairDebate = buildPairDebateInstructions(debateRounds, config, peerDebateEnabled);
  const weightInstructions = buildWeightInstructions(config);
  const evalPassesInstructions = buildEvalPassesInstructions(config);

  const pairDescriptions = pairs
    .map(
      (p) =>
        `- **Pair ${p.pair}**: ${p.left} vs ${p.right} -> winner`,
    )
    .join("\n");

  // Advocate definitions with constitution, output_goal, and peer awareness
  const advocateDefs = plans.plans
    .map((plan) => {
      const planFile = `plan-${plan.variant.name}.md`;
      return [
        `- **Advocate for ${plan.variant.name}**: Read \`${planFile}\` and become`,
        `  its champion. ${config.advocateInstructions}`,
        `  Quality principles you must follow:`,
        ...config.constitution.map((r, idx) => `    ${idx + 1}. ${r}`),
        `  The final merged plan must include these deliverables: ${config.outputGoal}`,
        buildAdvocatePeerAwareness(),
      ].join("\n");
    })
    .join("\n\n");

  return `# Agent Teams Merge -- Pairwise Tournament

I have generated ${plans.plans.length} plans for ${config.projectDescription || "the project"}.
Each plan was generated with a different focus. Your job is to run a pairwise
tournament to find the best elements and merge them into one final plan.

CRITICAL: You MUST use the TeamCreate tool to create the agent team for each pair.
Do NOT simulate the debate yourself by role-playing advocates in a single context.
Do NOT use the Agent tool to spawn independent subagents.
Only the TeamCreate tool creates a real multi-agent team where teammates
can see each other's messages and debate in real time.

## Plan Variants

${names.map((n) => `- ${n}`).join("\n")}

## Tournament Structure (${pairs.length} pairs, ${debateRounds} rounds each)

The tournament runs sequentially. Each pair produces a winner.
The winner advances to the next pair.

${pairDescriptions}
${weightInstructions}
${evalSummary}
${evalPassesInstructions}

## Instructions

BEFORE creating any team:
1. Read ALL plan files listed below using the Read tool
2. For each plan, note its 2-3 strongest unique contributions
3. Use these notes when defining each advocate's role

Do NOT create any team until you have read every plan.

IMPORTANT: When creating teams with TeamCreate, set the model for ALL
teammates to **${config.model}** (same as your model). Do NOT use the default model.

## Advocate Definitions

${advocateDefs}

## Per-Pair Debate Structure (${debateRounds} rounds)

For each pair, create a 2-advocate team and run the following debate:

${pairDebate}

After the debate, declare the winner for each dimension and overall.
The overall winner advances to the next pair.

## Execution

Create ONE team using TeamCreate. Then for each pair in order:

1. Spawn 2 advocates (one for each plan in the pair) using the Agent tool
2. Run all ${debateRounds} debate rounds
3. Declare the dimension winners and overall winner
4. Send a shutdown message to BOTH advocates from this pair:
   Use SendMessage with \`{"type": "shutdown_request"}\` to each advocate.
   Wait for them to confirm shutdown before proceeding.
5. Do NOT use TeamDelete between pairs — the team persists across all pairs.
   Only the advocates change; the team stays alive.
6. The winner advances to the next pair (or is the final winner)

CRITICAL: Do NOT call TeamDelete until the FINAL synthesis is written.
Between pairs, shut down advocates with shutdown_request, then spawn fresh ones.

## Final Synthesis

After the tournament is complete:

1. The final tournament winner is the BASE plan
2. Produce a MERGED PLAN starting from the winner's approach
3. For each dimension where a losing plan won, incorporate that content
4. Scan ALL source plans for unique insights not captured in any other plan.
   Include valuable ones with "[Source: variant-name]".
5. ${config.outputGoal}
6. Verify the merged plan against these quality principles:
${constitutionRules}
   Revise any sections that violate a principle.

## Output (CRITICAL)
Write the final merged plan (titled "${config.outputTitle}") to this exact file path
using the Write tool:
  ${mergePlanPath}

IMPORTANT: After completing ALL tournament pairs:
1. You (the lead) MUST synthesize the tournament results into a single merged plan
2. You MUST use the Write tool to save the complete plan to the output path above
3. The session is NOT complete until the merged plan file has been written
4. Do NOT end your session after running the tournament -- wait for all results, then synthesize${config.refinement ? "\n" + buildRefinementPhase(mergePlanPath) : ""}`;
}
