import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  writeInteractivePrompt,
  buildInteractiveArgs,
  buildInteractiveEnv,
} from "../../src/merge/interactive.js";
import {
  makePlan,
  makePlanSet,
  makeDefaultMergeConfig,
} from "../helpers/factories.js";

describe("writeInteractivePrompt", () => {
  const plans = makePlanSet([
    makePlan({
      variant: { name: "security", guidance: "" },
      content: "Security content",
    }),
    makePlan({
      variant: { name: "performance", guidance: "" },
      content: "Perf content",
    }),
  ]);
  const config = makeDefaultMergeConfig();
  const tmpDir = `${process.env.TMPDIR || "/tmp"}/cpc-interactive-test-${Date.now()}`;

  beforeEach(() => {
    fs.mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("writes merge-prompt.md to the plans directory", () => {
    const promptPath = writeInteractivePrompt(plans, config, tmpDir);
    expect(promptPath).toBe(path.resolve(tmpDir, "merge-prompt.md"));
    expect(fs.existsSync(promptPath)).toBe(true);
  });

  it("prompt contains advocate definitions", () => {
    const promptPath = writeInteractivePrompt(plans, config, tmpDir);
    const content = fs.readFileSync(promptPath, "utf-8");
    expect(content).toContain("Advocate 1 (security)");
    expect(content).toContain("Advocate 2 (performance)");
  });

  it("prompt contains output path instruction", () => {
    const promptPath = writeInteractivePrompt(plans, config, tmpDir);
    const content = fs.readFileSync(promptPath, "utf-8");
    expect(content).toContain("merged-plan.md");
  });

  it("prompt contains dimensions", () => {
    const promptPath = writeInteractivePrompt(plans, config, tmpDir);
    const content = fs.readFileSync(promptPath, "utf-8");
    for (const d of config.dimensions) {
      const name = typeof d === "string" ? d : d.name;
      expect(content).toContain(name);
    }
  });

  it("prompt contains constitution rules", () => {
    const promptPath = writeInteractivePrompt(plans, config, tmpDir);
    const content = fs.readFileSync(promptPath, "utf-8");
    for (const rule of config.constitution) {
      expect(content).toContain(rule);
    }
  });
});

describe("buildInteractiveArgs", () => {
  const config = makeDefaultMergeConfig();

  it("includes --model flag", () => {
    const args = buildInteractiveArgs(config, "/tmp/prompt.md", "/tmp/plans");
    expect(args).toContain("--model");
    expect(args).toContain(config.model);
  });

  it("defaults teammate display to --teammate-mode auto (split panes in tmux)", () => {
    const args = buildInteractiveArgs(config, "/tmp/prompt.md", "/tmp/plans");
    const i = args.indexOf("--teammate-mode");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe("auto");
  });

  it("honors an explicit teammate mode", () => {
    const args = buildInteractiveArgs(config, "/tmp/prompt.md", "/tmp/plans", {
      teammateMode: "tmux",
    });
    const i = args.indexOf("--teammate-mode");
    expect(args[i + 1]).toBe("tmux");
  });

  it("passes the config effort via --effort (config-driven, both fresh and resume)", () => {
    const fresh = buildInteractiveArgs(config, "/tmp/prompt.md", "/tmp/plans");
    const iFresh = fresh.indexOf("--effort");
    expect(iFresh).toBeGreaterThanOrEqual(0);
    expect(fresh[iFresh + 1]).toBe(config.effort);

    const resumed = buildInteractiveArgs(config, "/tmp/prompt.md", "/tmp/plans", {
      resumeSessionId: "sess-1",
    });
    const iRes = resumed.indexOf("--effort");
    expect(iRes).toBeGreaterThanOrEqual(0);
    expect(resumed[iRes + 1]).toBe(config.effort);
  });

  it("includes initial message referencing prompt path", () => {
    const args = buildInteractiveArgs(
      config,
      "/tmp/prompt.md",
      "/tmp/plans",
    );
    const lastArg = args[args.length - 1];
    expect(lastArg).toContain("/tmp/prompt.md");
    expect(lastArg).toContain("/tmp/plans");
  });

  it("does not include -p flag (interactive, not headless)", () => {
    const args = buildInteractiveArgs(config, "/tmp/prompt.md", "/tmp/plans");
    expect(args).not.toContain("-p");
  });

  it("fresh session sets --system-prompt and does not resume", () => {
    const args = buildInteractiveArgs(config, "/tmp/prompt.md", "/tmp/plans");
    expect(args).toContain("--system-prompt");
    expect(args).not.toContain("--resume");
    expect(args).toContain("--setting-sources");
  });

  it("resume-session passes --resume <id> and drops the system-prompt override", () => {
    const args = buildInteractiveArgs(config, "/tmp/prompt.md", "/tmp/plans", {
      resumeSessionId: "sess-abc123",
    });
    const i = args.indexOf("--resume");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe("sess-abc123");
    // resumed session keeps its own prompt + established settings/MCP
    expect(args).not.toContain("--system-prompt");
    expect(args).not.toContain("--setting-sources");
    expect(args).not.toContain("--strict-mcp-config");
    // still targets the model and kicks off the merge
    expect(args).toContain("--model");
    expect(args[args.length - 1]).toContain("/tmp/prompt.md");
  });

  it("resume-session still honors --dangerously-skip-permissions", () => {
    const args = buildInteractiveArgs(config, "/tmp/prompt.md", "/tmp/plans", {
      resumeSessionId: "sess-xyz",
      dangerouslySkipPermissions: true,
    });
    expect(args).toContain("--dangerously-skip-permissions");
    expect(args).toContain("--resume");
  });
});

describe("buildInteractiveEnv", () => {
  it("sets CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS", () => {
    const env = buildInteractiveEnv();
    expect(env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS).toBe("1");
  });

  it("sets CLAUDE_CODE_MAX_OUTPUT_TOKENS", () => {
    const env = buildInteractiveEnv();
    expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("128000");
  });

  it("preserves existing process.env", () => {
    const env = buildInteractiveEnv();
    expect(env.PATH).toBe(process.env.PATH);
  });
});
