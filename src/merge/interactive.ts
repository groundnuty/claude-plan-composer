/**
 * Interactive merge — launches Claude Code CLI with Agent Teams.
 *
 * Writes the merge prompt to disk, then spawns `claude` interactively
 * so the user can participate in the advocate debate.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import type { PlanSet } from "../types/plan.js";
import type { MergeConfig } from "../types/config.js";
import { buildTeamLeadPrompt } from "./prompt-builder.js";

/** Write the merge prompt to <plansDir>/merge-prompt.md and return the path */
export function writeInteractivePrompt(
  plans: PlanSet,
  config: MergeConfig,
  plansDir: string,
): string {
  const mergePlanPath = path.resolve(plansDir, "merged-plan.md");
  const prompt = buildTeamLeadPrompt(plans, config, mergePlanPath);
  const promptPath = path.resolve(plansDir, "merge-prompt.md");
  fs.writeFileSync(promptPath, prompt, "utf-8");
  return promptPath;
}

/** Build the CLI args array for the interactive claude session */
export function buildInteractiveArgs(
  config: MergeConfig,
  promptPath: string,
  plansDir: string,
): string[] {
  const args: string[] = ["--model", config.model];

  // Initial message — tells Claude to read the prompt file
  args.push(
    `Read the merge prompt at ${promptPath} and follow its instructions. The plan files are in ${plansDir}/.`,
  );

  return args;
}

/** Build the environment variables for the interactive session */
export function buildInteractiveEnv(): Record<string, string> {
  return {
    ...(process.env as Record<string, string>),
    CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1",
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: "128000",
  };
}

/**
 * Launch an interactive Claude Code merge session.
 *
 * Writes the merge prompt to disk, prints UX guidance, then spawns
 * `claude` with Agent Teams enabled. The user participates in the
 * merge debate interactively.
 *
 * This function does not return — it calls process.exit() after
 * the child process completes.
 */
export function launchInteractiveMerge(
  plans: PlanSet,
  config: MergeConfig,
  plansDir: string,
): never {
  const resolvedDir = path.resolve(plansDir);
  const promptPath = writeInteractivePrompt(plans, config, resolvedDir);
  const mergePlanPath = path.resolve(resolvedDir, "merged-plan.md");
  const args = buildInteractiveArgs(config, promptPath, resolvedDir);
  const env = buildInteractiveEnv();

  // Use work_dir as cwd if set (for .claude/ project config + source access),
  // otherwise fall back to the user's current directory.
  // Plan files are referenced by absolute path in the prompt, so they're
  // accessible regardless of cwd.
  const cwd = config.workDir || process.cwd();

  console.error(`Merge prompt written to: ${promptPath}`);
  console.error(`Output will be at: ${mergePlanPath}`);
  console.error(`Working directory: ${cwd}`);
  console.error("");
  console.error("Launching interactive Claude with Agent Teams...");
  console.error("");

  const result = spawnSync("claude", args, {
    stdio: "inherit",
    cwd,
    env,
  });

  if (result.error) {
    const err = result.error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      console.error(
        "Error: claude CLI not found on PATH. " +
          "Install Claude Code to use --interactive mode.",
      );
      process.exit(127);
    }
    console.error(`Error launching claude: ${err.message}`);
    process.exit(1);
  }

  process.exit(result.status ?? 1);
}
