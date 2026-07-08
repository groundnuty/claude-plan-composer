/**
 * Interactive merge — launches Claude Code CLI with Agent Teams.
 *
 * Writes the merge prompt to disk, then spawns `claude` interactively
 * so the user can participate in the advocate debate.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import type { PlanSet } from "../types/plan.js";
import type { MergeConfig } from "../types/config.js";
import {
  buildTeamLeadPrompt,
  AGENT_TEAMS_SYSTEM_PROMPT,
} from "./prompt-builder.js";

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

/** Options for launching an interactive merge session */
export interface InteractiveMergeOptions {
  /**
   * DANGEROUS: skip all permission prompts (default: false). Equivalent to
   * passing `--dangerously-skip-permissions` to the underlying `claude` CLI.
   *
   * When true, any tool the model decides to invoke (Bash, Write, Edit,
   * configured MCP servers) runs without confirmation. Combined with the
   * full inherited environment and arbitrary mcpServers from config, a
   * prompt-injection payload embedded in a source plan could exfiltrate
   * secrets or modify the working tree. Only enable for trusted sessions.
   */
  readonly dangerouslySkipPermissions?: boolean;

  /**
   * Teammate display mode passed to `claude --teammate-mode`. "auto" shows
   * each teammate in its own split pane when you're inside tmux / iTerm2 (and
   * falls back to in-process otherwise); "tmux" / "iterm2" force split panes;
   * "in-process" keeps everyone in one terminal. Defaults to "auto" so the
   * agent-team debate is visible in panes when run inside tmux. Since Claude
   * Code 2.1.179 the built-in default is "in-process", so cpc passes this to
   * restore the split-pane view.
   */
  readonly teammateMode?: string;

  /**
   * Resume an existing Claude Code session by id and run the merge inside it,
   * instead of starting a fresh session. Lets the merge agent inherit that
   * session's prior context (and its own persona/config), do the merge, and
   * stay open afterwards to keep working on the paper — one continuous session
   * for merge → write.
   *
   * When set, `--resume <id>` is passed to `claude` and the `--system-prompt`
   * override is dropped: a resumed session keeps the system prompt it was
   * created with (Claude Code will not re-set it, and the agent-teams
   * behaviour is carried by the merge-prompt file + the agent-teams env var).
   * Settings/MCP established at session creation persist across resume, so
   * those flags are omitted too.
   */
  readonly resumeSessionId?: string;
}

/**
 * If config has inline mcpServers, write them to a temp JSON file
 * and return the path. Claude CLI needs --mcp-config <file>.
 */
function writeMcpConfigIfNeeded(config: MergeConfig): string | undefined {
  // Prefer mcpConfig file path if set
  if (config.mcpConfig) {
    const resolved = path.isAbsolute(config.mcpConfig)
      ? config.mcpConfig
      : path.resolve(process.cwd(), config.mcpConfig);
    if (fs.existsSync(resolved)) return resolved;
  }

  // Write inline mcpServers to temp file
  if (Object.keys(config.mcpServers).length > 0) {
    const tmpFile = path.join(os.tmpdir(), `cpc-mcp-${process.pid}.json`);
    fs.writeFileSync(
      tmpFile,
      JSON.stringify({ mcpServers: config.mcpServers }, null, 2),
    );
    return tmpFile;
  }

  return undefined;
}

/** Build the CLI args array for the interactive claude session */
export function buildInteractiveArgs(
  config: MergeConfig,
  promptPath: string,
  plansDir: string,
  options: InteractiveMergeOptions = {},
): string[] {
  const resuming = Boolean(options.resumeSessionId);
  // Model + reasoning effort come from the merge-config so the interactive
  // merge is config-driven, not dependent on the session's ambient
  // settings.json. `--effort` sets the level for the (possibly resumed)
  // session; the team-lead prompt separately pins teammates to config.model.
  const args: string[] = [
    "--model",
    config.model,
    "--effort",
    config.effort,
    // Show the agent-team debate in split panes when inside tmux/iTerm2.
    // Default "auto" (the built-in default became "in-process" in 2.1.179).
    "--teammate-mode",
    options.teammateMode ?? "auto",
  ];

  if (resuming) {
    // Resume an existing session: it already carries its own system prompt,
    // settings, and MCP config, so we pass none of those (Claude Code would
    // reject --system-prompt on resume, and re-passing settings/MCP is at
    // best a no-op). We only need to point at the session and the model.
    args.push("--resume", options.resumeSessionId!);
  } else {
    // Fresh session: install the agent-teams system prompt and load config.
    args.push("--system-prompt", AGENT_TEAMS_SYSTEM_PROMPT);
  }

  // Note: maxTurns intentionally NOT passed — interactive mode has no
  // turn limit. The user controls when the session ends.

  // Permission mode
  if (options.dangerouslySkipPermissions) {
    args.push("--dangerously-skip-permissions");
  }

  if (!resuming) {
    // Setting sources — default to "project" (load .claude/ at cwd only,
    // exclude global user settings to prevent wild plugins/skills leaking in)
    const sources =
      config.settingSources.length > 0
        ? config.settingSources.join(",")
        : "project";
    args.push("--setting-sources", sources);

    // MCP config
    const mcpConfigPath = writeMcpConfigIfNeeded(config);
    if (mcpConfigPath) {
      args.push("--mcp-config", mcpConfigPath);
    }

    // Strict MCP
    if (config.strictMcp) {
      args.push("--strict-mcp-config");
    }
  }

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
  options: InteractiveMergeOptions = {},
): never {
  const resolvedDir = path.resolve(plansDir);
  const promptPath = writeInteractivePrompt(plans, config, resolvedDir);
  const mergePlanPath = path.resolve(resolvedDir, "merged-plan.md");
  const args = buildInteractiveArgs(config, promptPath, resolvedDir, options);
  const env = buildInteractiveEnv();

  // Use work_dir as cwd if set (for .claude/ project config + source access),
  // otherwise fall back to the user's current directory.
  // Plan files are referenced by absolute path in the prompt, so they're
  // accessible regardless of cwd.
  const cwd = config.workDir || process.cwd();

  console.error(`Merge prompt written to: ${promptPath}`);
  console.error(`Output will be at: ${mergePlanPath}`);
  console.error(`Working directory: ${cwd}`);
  console.error(
    `Model: ${config.model} · effort: ${config.effort} · teammate-mode: ${options.teammateMode ?? "auto"} ` +
      "(teammates: same model via the team-lead prompt; effort inherited; " +
      "split panes when inside tmux/iTerm2)",
  );
  if (options.resumeSessionId) {
    console.error(
      `Resuming session: ${options.resumeSessionId} ` +
        "(keeps its own system prompt + prior context; the merge runs inside it " +
        "and stays open afterwards for continued work).",
    );
  }
  console.error("");
  if (options.dangerouslySkipPermissions) {
    const mcpCount = Object.keys(config.mcpServers).length;
    console.error("⚠️  --dangerously-skip-permissions ENABLED");
    console.error(`   The session will execute any tool without confirmation.`);
    console.error(`   cwd: ${cwd}`);
    console.error(`   MCP servers: ${mcpCount}`);
    console.error(
      `   Only proceed if you trust the source plans and MCP config.`,
    );
    console.error("");
  }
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
