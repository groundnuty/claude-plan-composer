/**
 * Config validation ("doctor") — reports what a claude session will look like
 * with a given config. Purely descriptive — shows facts, not judgments.
 *
 * Static checks: filesystem validation, no API calls, instant.
 * Live checks (--live): spawns a minimal claude session to capture
 * the init message and report actual tools/plugins/MCP/skills.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { query, resolveSettings } from "@anthropic-ai/claude-agent-sdk";
import { getPlanUsage, type PlanUsage } from "../lib/sdk-helpers.js";
import type { GenerateConfig } from "../types/config.js";
import type { MergeConfig } from "../types/config.js";

// ── Types ──────────────────────────────────────────────────────────────────

export type LineColor = "green" | "red" | "blue" | "yellow" | "none";

export interface DoctorLine {
  readonly label: string;
  readonly value: string;
  readonly indent?: number;
  readonly color?: LineColor;
}

export interface DoctorReport {
  readonly sections: readonly DoctorSection[];
}

export interface DoctorSection {
  readonly title: string;
  readonly lines: readonly DoctorLine[];
}

// ── Helpers ────────────────────────────────────────────────────────────────

function line(
  label: string,
  value: string,
  indent = 0,
  color: LineColor = "none",
): DoctorLine {
  return { label, value, indent, color };
}

function fileStatus(filePath: string): string {
  try {
    if (fs.statSync(filePath).isFile()) return "exists";
  } catch {
    /* empty */
  }
  return "NOT FOUND";
}

function dirStatus(dirPath: string): string {
  try {
    if (fs.statSync(dirPath).isDirectory()) return "exists";
  } catch {
    /* empty */
  }
  return "NOT FOUND";
}

// ── Nested Session Detection ───────────────────────────────────────────────

/** Check if we're running inside a Claude Code session */
export function isInsideClaudeCode(): boolean {
  return (
    process.env.CLAUDECODE !== undefined || process.env.SESSION_ID !== undefined
  );
}

// ── Generate Config Report ─────────────────────────────────────────────────

export function reportGenerateConfig(config: GenerateConfig): DoctorSection {
  const lines: DoctorLine[] = [];

  lines.push(line("model", config.model));
  lines.push(line("max_turns", String(config.maxTurns)));
  lines.push(line("timeout", `${config.timeoutMs / 1000}s`));

  if (config.workDir) {
    const status = dirStatus(config.workDir);
    const hasClaude =
      status === "exists" &&
      dirStatus(path.join(config.workDir, ".claude")) === "exists";
    lines.push(
      line(
        "work_dir",
        `${config.workDir} (${status}${hasClaude ? ", has .claude/" : ""})`,
      ),
    );
  }

  for (const dir of config.additionalDirs) {
    lines.push(line("additional_dir", `${dir} (${dirStatus(dir)})`));
  }

  if (config.prompt) {
    lines.push(
      line("prompt", `${config.prompt} (${fileStatus(config.prompt)})`),
    );
  }

  if (config.systemPrompt) {
    if (
      config.systemPrompt.endsWith(".md") ||
      config.systemPrompt.endsWith(".txt")
    ) {
      lines.push(
        line(
          "system_prompt",
          `${config.systemPrompt} (${fileStatus(config.systemPrompt)})`,
        ),
      );
    } else {
      lines.push(
        line("system_prompt", `inline (${config.systemPrompt.length} chars)`),
      );
    }
  }

  lines.push(line("variants", String(config.variants.length)));
  for (const v of config.variants) {
    const promptStatus = v.promptFile
      ? ` — promptFile: ${fileStatus(v.promptFile)}`
      : "";
    lines.push(line("", `${v.name}${promptStatus}`, 1));
  }

  lines.push(line("tools", config.tools.join(", ")));

  const mcpTools = config.tools.filter((t) => t.startsWith("mcp__"));
  if (mcpTools.length > 0) {
    lines.push(
      line(
        "mcp_tools",
        `${mcpTools.length} (use --live to verify availability)`,
      ),
    );
  }

  if (Object.keys(config.mcpServers).length > 0) {
    lines.push(
      line(
        "mcp_servers",
        `${Object.keys(config.mcpServers).length} configured inline`,
      ),
    );
  }

  lines.push(
    line(
      "setting_sources",
      config.settingSources.length > 0
        ? config.settingSources.join(", ")
        : "(default — all)",
    ),
  );
  lines.push(line("strict_mcp", String(config.strictMcp)));
  lines.push(line("auto_lenses", String(config.autoLenses)));
  lines.push(line("self_reflection", String(config.selfReflection)));

  return { title: "Generate config", lines };
}

// ── Merge Config Report ────────────────────────────────────────────────────

export function reportMergeConfig(config: MergeConfig): DoctorSection {
  const lines: DoctorLine[] = [];

  lines.push(line("model", config.model));
  lines.push(line("strategy", config.strategy));
  lines.push(line("max_turns", String(config.maxTurns)));
  lines.push(line("timeout", `${config.timeoutMs / 1000}s`));
  lines.push(line("merge_stages", String(config.mergeStages)));
  lines.push(line("typed_resolution", String(config.typedResolution)));
  lines.push(line("holistic", String(config.holistic)));
  lines.push(line("comparison_method", config.comparisonMethod));

  if (config.workDir) {
    const status = dirStatus(config.workDir);
    const hasClaude =
      status === "exists" &&
      dirStatus(path.join(config.workDir, ".claude")) === "exists";
    lines.push(
      line(
        "work_dir",
        `${config.workDir} (${status}${hasClaude ? ", has .claude/" : ""})`,
      ),
    );
  }

  if (config.mcpConfig) {
    const resolved = path.isAbsolute(config.mcpConfig)
      ? config.mcpConfig
      : path.resolve(process.cwd(), config.mcpConfig);
    lines.push(line("mcp_config", `${resolved} (${fileStatus(resolved)})`));
  }

  lines.push(line("dimensions", String(config.dimensions.length)));
  for (const d of config.dimensions) {
    const name = typeof d === "string" ? d : `${d.name} (weight: ${d.weight})`;
    lines.push(line("", name, 1));
  }

  lines.push(line("constitution", `${config.constitution.length} rules`));
  lines.push(
    line("project_description", config.projectDescription || "(none)"),
  );
  lines.push(line("role", config.role));

  return { title: "Merge config", lines };
}

// ── Plans Directory Report ─────────────────────────────────────────────────

export function reportPlansDir(plansDir: string): DoctorSection {
  const lines: DoctorLine[] = [];

  const status = dirStatus(plansDir);
  lines.push(line("path", `${plansDir} (${status})`));

  if (status !== "exists") {
    return { title: "Plans directory", lines };
  }

  const planFiles = fs
    .readdirSync(plansDir)
    .filter((f) => f.startsWith("plan-") && f.endsWith(".md"))
    .sort();

  lines.push(line("plan files", String(planFiles.length)));

  let validCount = 0;
  for (const file of planFiles) {
    const filePath = path.join(plansDir, file);
    const size = fs.statSync(filePath).size;
    const sizeStr =
      size < 1000
        ? `${size} bytes (< 1000, will be skipped)`
        : `${(size / 1024).toFixed(0)} KB`;
    lines.push(line("", `${file}: ${sizeStr}`, 1));
    if (size >= 1000) validCount++;
  }

  lines.push(line("valid for merge", `${validCount} (need >= 2)`));

  return { title: "Plans directory", lines };
}

// ── Interactive Check ──────────────────────────────────────────────────────

export function reportInteractive(): DoctorSection {
  const lines: DoctorLine[] = [];

  const result = spawnSync("claude", ["--version"], {
    stdio: "pipe",
    timeout: 5000,
  });

  if (result.error) {
    lines.push(line("claude CLI", "NOT FOUND on PATH"));
  } else {
    lines.push(line("claude CLI", result.stdout?.toString().trim() || "found"));
  }

  return { title: "Interactive", lines };
}

// ── Live Session Check ─────────────────────────────────────────────────────

export interface LiveContextUsage {
  readonly totalTokens: number;
  readonly maxTokens: number;
  readonly percentage: number;
  readonly model: string;
  readonly categories: readonly {
    readonly name: string;
    readonly tokens: number;
  }[];
}

export interface LiveSessionInfo {
  readonly tools: readonly string[];
  readonly mcpServers: readonly { name: string; status: string }[];
  readonly plugins: readonly string[];
  readonly skills: readonly string[];
  readonly model: string;
  readonly version: string;
  /** Initial context usage snapshot — undefined if getContextUsage() failed. */
  readonly contextUsage?: LiveContextUsage;
}

/**
 * Capture session capabilities via a minimal headless SDK session.
 *
 * Uses the Agent SDK's `query()` rather than spawning the `claude` CLI
 * directly so the doctor exercises the same code path the rest of the
 * pipeline uses (same SDK options, same MCP handling, same setting
 * sources). Cost: ~$0.05 for the haiku init.
 *
 * Returns `null` if the init message never arrives (timeout, auth
 * failure, no claude binary on PATH).
 */
export async function captureLiveSession(
  cwd?: string,
  settingSources?: ReadonlyArray<"user" | "project" | "local">,
): Promise<LiveSessionInfo | null> {
  // Remove CLAUDECODE from env to avoid nested session detection.
  const env: Record<string, string> = { ...process.env } as Record<
    string,
    string
  >;
  delete env.CLAUDECODE;
  delete env.SESSION_ID;

  try {
    const stream = query({
      prompt: "Reply OK",
      options: {
        title: "cpc:doctor:live-check",
        maxTurns: 1,
        model: "haiku",
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        cwd,
        settingSources: settingSources ? [...settingSources] : [],
        persistSession: false,
        env,
      },
    });

    let baseline: LiveSessionInfo | null = null;
    for await (const msg of stream) {
      if (msg.type === "system" && msg.subtype === "init") {
        baseline = {
          tools: msg.tools ?? [],
          mcpServers: (msg.mcp_servers ?? []).map((s) => ({
            name: s.name ?? "unknown",
            status: s.status ?? "unknown",
          })),
          plugins: (msg.plugins ?? []).map((p) => p.name ?? "unknown"),
          skills: msg.skills ?? [],
          model: msg.model ?? "unknown",
          version: msg.claude_code_version ?? "unknown",
        };

        // Sample the initial context usage while the session is still
        // live. Best-effort — if the SDK doesn't support control methods
        // on this transport, we just return the baseline without usage.
        let contextUsage: LiveContextUsage | undefined;
        try {
          const usage = await stream.getContextUsage();
          contextUsage = {
            totalTokens: usage.totalTokens,
            maxTokens: usage.maxTokens,
            percentage: usage.percentage,
            model: usage.model,
            categories: usage.categories.map((c) => ({
              name: c.name,
              tokens: c.tokens,
            })),
          };
        } catch {
          // Control method not supported or session already closed.
          contextUsage = undefined;
        }

        return contextUsage ? { ...baseline, contextUsage } : baseline;
      }
    }
    return baseline;
  } catch {
    return null;
  }
}

/**
 * Probe plan/credit usage via a minimal live SDK session.
 *
 * Starts a 1-turn haiku session and reads the experimental usage control
 * method while the session is live (the method requires an active stream).
 * Tells the operator whether they are on a subscription or a metered API key
 * (`subscriptionType`), and how much of their rate-limit windows is used —
 * the signal that matters after the June 2026 Agent-SDK-credit change.
 *
 * Returns `null` if the SDK build lacks the method, the session never inits,
 * or no billing profile is attached. Cost: ~$0.05.
 */
export async function capturePlanUsage(
  cwd?: string,
  settingSources?: ReadonlyArray<"user" | "project" | "local">,
): Promise<PlanUsage | null> {
  const env: Record<string, string> = { ...process.env } as Record<
    string,
    string
  >;
  delete env.CLAUDECODE;
  delete env.SESSION_ID;

  try {
    const stream = query({
      prompt: "Reply OK",
      options: {
        title: "cpc:doctor:usage-check",
        maxTurns: 1,
        model: "haiku",
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        cwd,
        settingSources: settingSources ? [...settingSources] : [],
        persistSession: false,
        env,
      },
    });

    for await (const msg of stream) {
      if (msg.type === "system" && msg.subtype === "init") {
        // Read usage while the session is still live.
        return await getPlanUsage(stream);
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** Report plan/credit usage (subscription vs API, rate-limit windows). */
export function reportPlanUsage(usage: PlanUsage): DoctorSection {
  const lines: DoctorLine[] = [];

  const sub = usage.subscription_type;
  lines.push(
    line(
      "billing",
      sub
        ? `subscription (${sub})`
        : "metered API key (no subscription on this session)",
      0,
      sub ? "green" : "yellow",
    ),
  );

  lines.push(
    line("session_cost", `$${usage.session.total_cost_usd.toFixed(4)}`),
  );

  if (!usage.rate_limits_available || !usage.rate_limits) {
    lines.push(
      line("rate_limits", "not available (API key / 3P provider / no profile)"),
    );
    return { title: "Plan usage", lines };
  }

  const windows: [
    string,
    { utilization: number | null; resets_at: string | null } | null | undefined,
  ][] = [
    ["5-hour", usage.rate_limits.five_hour],
    ["7-day", usage.rate_limits.seven_day],
  ];
  for (const [label, w] of windows) {
    if (!w || w.utilization === null) continue;
    const resets = w.resets_at ? ` (resets ${w.resets_at})` : "";
    const color =
      w.utilization >= 90 ? "red" : w.utilization >= 70 ? "yellow" : "green";
    lines.push(
      line(label, `${w.utilization.toFixed(0)}% used${resets}`, 0, color),
    );
  }

  return { title: "Plan usage", lines };
}

/** Report live session capabilities */
export function reportLiveSession(
  session: LiveSessionInfo,
  expectedTools?: readonly string[],
): DoctorSection {
  const lines: DoctorLine[] = [];

  lines.push(line("claude_code", `${session.version}`));
  lines.push(line("model", session.model));
  lines.push(line("tools", String(session.tools.length)));

  // MCP servers
  lines.push(line("mcp_servers", String(session.mcpServers.length)));
  for (const s of session.mcpServers) {
    lines.push(line("", `${s.name}: ${s.status}`, 1));
  }

  // Plugins
  lines.push(
    line(
      "plugins",
      `${session.plugins.length} (${session.plugins.join(", ")})`,
    ),
  );

  // Skills
  lines.push(line("skills", String(session.skills.length)));

  // Initial context usage (when available)
  if (session.contextUsage) {
    const u = session.contextUsage;
    const pct = u.percentage.toFixed(1);
    lines.push(
      line(
        "context_usage",
        `${u.totalTokens.toLocaleString()} / ${u.maxTokens.toLocaleString()} (${pct}%)`,
      ),
    );
    // Show the top-3 categories by token count so users can spot bloat
    const topCategories = [...u.categories]
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 3);
    for (const cat of topCategories) {
      lines.push(line("", `${cat.name}: ${cat.tokens.toLocaleString()}`, 1));
    }
  }

  // Expected tool check
  if (expectedTools && expectedTools.length > 0) {
    lines.push(line("expected_tools", ""));
    const actualToolSet = new Set(session.tools);
    for (const tool of expectedTools) {
      const available = actualToolSet.has(tool);
      lines.push(
        line(
          "",
          `${tool}: ${available ? "available" : "NOT AVAILABLE"}`,
          1,
          available ? "green" : "blue",
        ),
      );
    }
  }

  return { title: "Live session", lines };
}

// ── Config vs Live Diff ────────────────────────────────────────────────────

export interface ConfigIntent {
  readonly tools: readonly string[];
  readonly mcpServers: number;
  readonly settingSources: readonly string[];
}

/** Extract config intent from a generate config */
export function extractConfigIntent(config: GenerateConfig): ConfigIntent {
  return {
    tools: config.tools,
    mcpServers: Object.keys(config.mcpServers).length,
    settingSources: config.settingSources,
  };
}

/** Compare config intent vs live session reality */
export function reportDiff(
  intent: ConfigIntent,
  session: LiveSessionInfo,
): DoctorSection {
  const lines: DoctorLine[] = [];

  // Claude Code built-in tools — always present, not configurable.
  // Updated for SDK 0.3.142+: TodoWrite was replaced by the Task tools
  // family (TaskCreate / TaskUpdate / TaskGet / TaskList). The legacy
  // name is kept in this list too so the doctor's diff against older
  // recorded sessions or third-party configs still recognises it.
  const BUILTIN_TOOLS = new Set([
    "Task",
    "TaskOutput",
    "TaskStop",
    "TaskCreate",
    "TaskUpdate",
    "TaskGet",
    "TaskList",
    "Bash",
    "Glob",
    "Grep",
    "Read",
    "Edit",
    "Write",
    "NotebookEdit",
    "WebFetch",
    "WebSearch",
    "TodoWrite", // legacy — deprecated since SDK 0.2.136, removed 0.3.142
    "AskUserQuestion",
    "Skill",
    "ToolSearch",
    "LSP",
    "EnterPlanMode",
    "ExitPlanMode",
    "EnterWorktree",
    "ExitWorktree",
    "SendMessage",
    "TeamCreate",
    "TeamDelete",
    "CronCreate",
    "CronDelete",
    "CronList",
    "Agent",
  ]);

  // Tools diff
  const intentToolSet = new Set(intent.tools);
  const liveToolSet = new Set(session.tools);
  const unexpected = session.tools.filter((t) => !intentToolSet.has(t));
  const builtinExtra = unexpected.filter((t) => BUILTIN_TOOLS.has(t));
  const trulyUnexpected = unexpected.filter((t) => !BUILTIN_TOOLS.has(t));
  const missing = intent.tools.filter((t) => !liveToolSet.has(t));

  lines.push(
    line(
      "tools",
      `config=${intent.tools.length}, live=${session.tools.length}`,
    ),
  );

  // Green: tools in config that are available
  const matched = intent.tools.filter((t) => liveToolSet.has(t));
  if (matched.length > 0) {
    lines.push(
      line("", `${matched.length} configured tools available`, 1, "green"),
    );
  }

  // Built-in tools (not red — they're always present)
  if (builtinExtra.length > 0) {
    lines.push(
      line("", `+${builtinExtra.length} built-in (always present)`, 1),
    );
  }

  // Red: truly unexpected tools (MCP tools from unwanted servers, etc.)
  if (trulyUnexpected.length > 0) {
    lines.push(
      line(
        "",
        `+${trulyUnexpected.length} unexpected: ${trulyUnexpected.join(", ")}`,
        1,
        "red",
      ),
    );
  }

  // Blue: tools in config but missing from session
  if (missing.length > 0) {
    lines.push(
      line(
        "",
        `${missing.length} in config but missing: ${missing.join(", ")}`,
        1,
        "blue",
      ),
    );
  }

  if (unexpected.length === 0 && missing.length === 0) {
    lines.push(line("", "exact match", 1, "green"));
  }

  // Plugins — loaded from setting_sources, not directly from config
  if (session.plugins.length > 0) {
    lines.push(
      line(
        "plugins",
        `${session.plugins.length}: ${session.plugins.join(", ")}`,
      ),
    );
  } else {
    lines.push(line("plugins", "none"));
  }

  // Skills
  if (session.skills.length > 0) {
    lines.push(
      line("skills", `config=0, live=${session.skills.length}`, 0, "red"),
    );
  } else {
    lines.push(line("skills", "none (matches config)", 0, "green"));
  }

  // MCP servers
  lines.push(
    line(
      "mcp_servers",
      `config=${intent.mcpServers}, live=${session.mcpServers.length}`,
    ),
  );
  for (const s of session.mcpServers) {
    const isCloudMcp = s.name.startsWith("claude.ai");
    // Check if any config tool references this server
    const serverKey = s.name
      .replace(/^claude\.ai /, "claude_ai_")
      .replace(/\s+/g, "_");
    const hasTool = intent.tools.some((t) => t.includes(serverKey));

    if (s.status !== "connected") {
      lines.push(line("", `${s.name}: ${s.status}`, 1, "yellow"));
    } else if (hasTool) {
      lines.push(
        line("", `${s.name}: ${s.status} (used by config)`, 1, "green"),
      );
    } else if (isCloudMcp) {
      lines.push(line("", `${s.name}: ${s.status} (built-in cloud MCP)`, 1));
    } else {
      lines.push(line("", `${s.name}: ${s.status} (not in config)`, 1, "red"));
    }
  }

  // Setting sources advisory
  if (intent.settingSources.length === 0) {
    lines.push(
      line(
        "setting_sources",
        "default (all) — global plugins/skills/MCP will load",
        0,
        "yellow",
      ),
    );
    if (session.plugins.length > 0 || session.skills.length > 0) {
      lines.push(
        line(
          "",
          "tip: set setting_sources: [project] in config to prevent global leakage",
          1,
          "blue",
        ),
      );
    }
  } else {
    lines.push(
      line("setting_sources", intent.settingSources.join(", "), 0, "green"),
    );
  }

  return { title: "Config vs Live — differences", lines };
}

// ── Resolved Settings (alpha — SDK 0.2.136+) ──────────────────────────────

/**
 * Report what Claude Code settings the SDK would resolve for the given
 * cwd, WITHOUT spawning a session. Uses the SDK's same merge engine as
 * `query()` does — useful for comparing config intent against effective
 * settings before paying for a live probe.
 *
 * Returns a "not available" section when the alpha API fails so the
 * doctor degrades gracefully on older SDKs.
 */
export async function reportResolvedSettings(
  cwd?: string,
): Promise<DoctorSection> {
  const lines: DoctorLine[] = [];

  try {
    const resolved = await resolveSettings({ cwd });

    const sourceCount = resolved.sources.length;
    lines.push(line("sources", String(sourceCount)));
    for (const src of resolved.sources) {
      const label = src.source + (src.path ? ` (${src.path})` : "");
      lines.push(line("", label, 1));
    }

    const eff = resolved.effective ?? {};
    const topKeys = Object.keys(eff);
    lines.push(line("effective_keys", String(topKeys.length)));

    // Show provenance for a handful of high-signal keys
    const SHOW_KEYS = [
      "permissions",
      "enabledPlugins",
      "enabledMcpServers",
      "allowedTools",
      "defaultMode",
    ] as const;
    for (const k of SHOW_KEYS) {
      if (k in eff) {
        const prov = resolved.provenance[k as keyof typeof resolved.provenance];
        const provLabel = prov ? `from ${prov.source}` : "(no provenance)";
        lines.push(line(k, provLabel, 1));
      }
    }
  } catch (err) {
    lines.push(
      line(
        "resolveSettings",
        `unavailable (${err instanceof Error ? err.message : String(err)})`,
        0,
        "yellow",
      ),
    );
    lines.push(
      line(
        "",
        "requires SDK 0.2.136+ — current install may not support the alpha API",
        1,
        "blue",
      ),
    );
  }

  return { title: "Resolved Claude Code settings", lines };
}

// ── Formatter ──────────────────────────────────────────────────────────────

// ANSI color codes
const COLORS: Record<LineColor, string> = {
  green: "\x1b[32m",
  red: "\x1b[31m",
  blue: "\x1b[34m",
  yellow: "\x1b[33m",
  none: "",
};
const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";

function colorize(text: string, color: LineColor): string {
  if (color === "none") return text;
  return `${COLORS[color]}${text}${RESET}`;
}

export function formatReport(report: DoctorReport): string {
  const output: string[] = [];

  for (const section of report.sections) {
    output.push(`${BOLD}${section.title}:${RESET}`);
    for (const l of section.lines) {
      const pad = "  ".repeat(1 + (l.indent ?? 0));
      const color = l.color ?? "none";
      const text = l.label ? `${l.label}: ${l.value}` : l.value;
      output.push(`${pad}${colorize(text, color)}`);
    }
    output.push("");
  }

  return output.join("\n");
}
