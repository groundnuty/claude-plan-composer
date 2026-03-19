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
