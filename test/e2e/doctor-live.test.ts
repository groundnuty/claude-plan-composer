/**
 * E2E tests for cpc doctor --live.
 *
 * These tests spawn real claude sessions (haiku, 1 turn, ~$0.05 each).
 * Run with: make -f dev.mk test-e2e
 * NOT included in default `vitest run` (test/e2e/ is excluded in vitest.config.ts).
 */

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import {
  captureLiveSession,
  reportLiveSession,
  reportGenerateConfig,
  reportMergeConfig,
  reportInteractive,
  reportPlansDir,
  formatReport,
} from "../../src/doctor/index.js";
import type { DoctorSection } from "../../src/doctor/index.js";
import {
  resolveGenerateConfig,
  resolveMergeConfig,
} from "../../src/pipeline/index.js";

// Path-dependent test suites — only run for the maintainer who has these
// directories. External contributors and CI skip them automatically rather
// than burning ~$0.05/run on API calls that fail downstream with cryptic
// "config.yaml not found" errors.
const ASE_CONFIG_DIR =
  process.env.CPC_ASE_CONFIG_DIR ??
  "/Users/orzech/Dropbox/home/repos/papers/claude-plan-composer-paper/cpc-config-ase-rt";
const DAYTRADER_EXPERIMENT = "eval/experiments/daytrader";

const HAS_ASE_CONFIG = fs.existsSync(`${ASE_CONFIG_DIR}/config.yaml`);
const HAS_DAYTRADER = fs.existsSync(`${DAYTRADER_EXPERIMENT}/results/c3`);

function findLine(section: DoctorSection, label: string): string | undefined {
  return section.lines.find((l) => l.label === label)?.value;
}

describe("doctor --live: session capabilities", () => {
  it("captures live session info", async () => {
    const session = await captureLiveSession();
    expect(session).not.toBeNull();
    expect(session!.tools.length).toBeGreaterThan(10);
    expect(session!.version).toMatch(/^\d+\.\d+/);
  }, 60000);

  it("Scholar Gateway is connected", async () => {
    const session = await captureLiveSession();
    expect(session).not.toBeNull();
    const scholar = session!.mcpServers.find((s) =>
      s.name.includes("Scholar Gateway"),
    );
    expect(scholar).toBeDefined();
    expect(scholar!.status).toBe("connected");
  }, 60000);

  it("Context7 is connected", async () => {
    const session = await captureLiveSession();
    expect(session).not.toBeNull();
    const ctx7 = session!.mcpServers.find((s) => s.name.includes("context7"));
    expect(ctx7).toBeDefined();
    expect(ctx7!.status).toBe("connected");
  }, 60000);

  it("expected MCP tools are available", async () => {
    const session = await captureLiveSession();
    expect(session).not.toBeNull();

    const expectedTools = [
      "mcp__claude_ai_Scholar_Gateway__semanticSearch",
      "mcp__plugin_context7_context7__resolve-library-id",
      "mcp__plugin_context7_context7__query-docs",
    ];

    const section = reportLiveSession(session!, expectedTools);
    const notAvailable = section.lines.filter((l) =>
      l.value.includes("NOT AVAILABLE"),
    );
    expect(notAvailable).toHaveLength(0);
  }, 60000);
});

describe.skipIf(!HAS_ASE_CONFIG)("doctor: ASE config validation", () => {
  it("generate config reports 6 variants", async () => {
    const config = await resolveGenerateConfig({
      cliConfigPath: `${ASE_CONFIG_DIR}/config.yaml`,
    });
    const section = reportGenerateConfig(config);
    expect(findLine(section, "variants")).toBe("6");
  });

  it("generate config reports existing work_dir", async () => {
    const config = await resolveGenerateConfig({
      cliConfigPath: `${ASE_CONFIG_DIR}/config.yaml`,
    });
    const section = reportGenerateConfig(config);
    expect(findLine(section, "work_dir")).toContain("exists");
  });

  it("merge config reports agent-teams strategy", async () => {
    const config = await resolveMergeConfig({
      cliConfigPath: `${ASE_CONFIG_DIR}/merge-config.yaml`,
    });
    const section = reportMergeConfig(config);
    expect(findLine(section, "strategy")).toBe("agent-teams");
  });

  it("merge config reports 5 dimensions", async () => {
    const config = await resolveMergeConfig({
      cliConfigPath: `${ASE_CONFIG_DIR}/merge-config.yaml`,
    });
    const section = reportMergeConfig(config);
    expect(findLine(section, "dimensions")).toBe("5");
  });

  it("claude CLI is available", () => {
    const section = reportInteractive();
    expect(findLine(section, "claude CLI")).not.toContain("NOT FOUND");
  });
});

describe.skipIf(!HAS_DAYTRADER)("doctor: DayTrader plans", () => {
  it("c3 directory has valid plans", () => {
    const section = reportPlansDir(`${DAYTRADER_EXPERIMENT}/results/c3`);
    expect(findLine(section, "valid for merge")).toContain("4");
  });

  it("c0 directory has only 1 plan", () => {
    const section = reportPlansDir(`${DAYTRADER_EXPERIMENT}/results/c0`);
    expect(findLine(section, "valid for merge")).toContain("1");
  });
});

describe.skipIf(!HAS_ASE_CONFIG)("doctor: formatted output", () => {
  it("produces readable output", async () => {
    const config = await resolveGenerateConfig({
      cliConfigPath: `${ASE_CONFIG_DIR}/config.yaml`,
    });
    const section = reportGenerateConfig(config);
    const output = formatReport({ sections: [section] });
    expect(output).toContain("Generate config:");
    expect(output).toMatch(/model: .*opus/i);
    expect(output).toContain("variants: 6");
  });
});
