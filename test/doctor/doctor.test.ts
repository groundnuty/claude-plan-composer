import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  reportGenerateConfig,
  reportMergeConfig,
  reportPlansDir,
  reportLiveSession,
  formatReport,
  isInsideClaudeCode,
} from "../../src/doctor/index.js";
import type { LiveSessionInfo, DoctorSection } from "../../src/doctor/index.js";
import {
  makeDefaultMergeConfig,
} from "../helpers/factories.js";
import type { GenerateConfig } from "../../src/types/config.js";

const tmpDir = path.resolve(
  process.env.TMPDIR || "/tmp",
  `cpc-doctor-test-${Date.now()}`,
);

function makeGenerateConfig(overrides: Partial<GenerateConfig> = {}): GenerateConfig {
  return {
    model: "sonnet",
    maxTurns: 80,
    timeoutMs: 600000,
    workDir: "",
    prompt: undefined,
    context: undefined,
    additionalDirs: [],
    mcpConfig: undefined,
    mcpServers: {},
    strictMcp: true,
    tools: ["Read", "Write"],
    settingSources: [],
    sessionSettings: {},
    systemPrompt: undefined,
    variants: [
      { name: "security", guidance: "" },
      { name: "performance", guidance: "" },
    ],
    autoLenses: false,
    sequentialDiversity: false,
    staggerMs: 0,
    lensModel: "haiku",
    lensCount: 4,
    lensTimeoutMs: 120000,
    minOutputBytes: 5000,
    diversityThreshold: 0.3,
    selfReflection: false,
    ...overrides,
  };
}

beforeEach(() => {
  fs.mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function findLine(section: DoctorSection, label: string): string | undefined {
  return section.lines.find((l) => l.label === label)?.value;
}

describe("reportGenerateConfig", () => {
  it("reports model and turns", () => {
    const config = makeGenerateConfig();
    const section = reportGenerateConfig(config);
    expect(findLine(section, "model")).toBe("sonnet");
    expect(findLine(section, "max_turns")).toBe("80");
  });

  it("reports work_dir status", () => {
    const config = makeGenerateConfig({ workDir: tmpDir });
    const section = reportGenerateConfig(config);
    expect(findLine(section, "work_dir")).toContain("exists");
  });

  it("reports missing work_dir", () => {
    const config = makeGenerateConfig({ workDir: "/nonexistent/dir" });
    const section = reportGenerateConfig(config);
    expect(findLine(section, "work_dir")).toContain("NOT FOUND");
  });

  it("reports variant count", () => {
    const config = makeGenerateConfig();
    const section = reportGenerateConfig(config);
    expect(findLine(section, "variants")).toBe("2");
  });

  it("reports missing promptFile", () => {
    const config = makeGenerateConfig({
      variants: [{ name: "test", guidance: "", promptFile: "/nonexistent.md" }],
    });
    const section = reportGenerateConfig(config);
    const variantLine = section.lines.find(
      (l) => l.indent === 1 && l.value.includes("NOT FOUND"),
    );
    expect(variantLine).toBeDefined();
  });

  it("reports MCP tools count", () => {
    const config = makeGenerateConfig({
      tools: ["Read", "mcp__scholar__search"],
    });
    const section = reportGenerateConfig(config);
    expect(findLine(section, "mcp_tools")).toContain("1");
  });

  it("reports prompt file status", () => {
    const promptPath = path.join(tmpDir, "prompt.md");
    fs.writeFileSync(promptPath, "# Test");
    const config = makeGenerateConfig({ prompt: promptPath });
    const section = reportGenerateConfig(config);
    expect(findLine(section, "prompt")).toContain("exists");
  });
});

describe("reportMergeConfig", () => {
  it("reports strategy and model", () => {
    const config = makeDefaultMergeConfig();
    const section = reportMergeConfig(config);
    expect(findLine(section, "strategy")).toBe("simple");
    expect(findLine(section, "model")).toBeDefined();
  });

  it("reports dimension count", () => {
    const config = makeDefaultMergeConfig();
    const section = reportMergeConfig(config);
    expect(findLine(section, "dimensions")).toBeDefined();
  });

  it("reports missing work_dir", () => {
    const config = makeDefaultMergeConfig({ workDir: "/nonexistent" });
    const section = reportMergeConfig(config);
    expect(findLine(section, "work_dir")).toContain("NOT FOUND");
  });
});

describe("reportPlansDir", () => {
  it("reports missing directory", () => {
    const section = reportPlansDir("/nonexistent");
    expect(findLine(section, "path")).toContain("NOT FOUND");
  });

  it("reports empty directory", () => {
    const section = reportPlansDir(tmpDir);
    expect(findLine(section, "plan files")).toBe("0");
  });

  it("reports plan sizes", () => {
    fs.writeFileSync(path.join(tmpDir, "plan-a.md"), "x".repeat(2000));
    fs.writeFileSync(path.join(tmpDir, "plan-b.md"), "tiny");
    const section = reportPlansDir(tmpDir);
    expect(findLine(section, "valid for merge")).toContain("1");
    const smallLine = section.lines.find(
      (l) => l.value.includes("will be skipped"),
    );
    expect(smallLine).toBeDefined();
  });

  it("reports valid plan count", () => {
    fs.writeFileSync(path.join(tmpDir, "plan-a.md"), "x".repeat(2000));
    fs.writeFileSync(path.join(tmpDir, "plan-b.md"), "x".repeat(3000));
    const section = reportPlansDir(tmpDir);
    expect(findLine(section, "valid for merge")).toContain("2");
  });
});

describe("reportLiveSession", () => {
  const mockSession: LiveSessionInfo = {
    tools: ["Read", "Write", "mcp__scholar__search"],
    mcpServers: [
      { name: "Scholar Gateway", status: "connected" },
      { name: "Google Calendar", status: "needs-auth" },
    ],
    plugins: ["context7", "superpowers"],
    skills: ["debug", "simplify"],
    model: "haiku",
    version: "2.1.78",
  };

  it("reports tool count", () => {
    const section = reportLiveSession(mockSession);
    expect(findLine(section, "tools")).toBe("3");
  });

  it("reports MCP server statuses", () => {
    const section = reportLiveSession(mockSession);
    const serverLines = section.lines.filter(
      (l) => l.indent === 1 && l.value.includes(":"),
    );
    expect(serverLines.length).toBe(2);
    expect(serverLines[0].value).toContain("connected");
    expect(serverLines[1].value).toContain("needs-auth");
  });

  it("reports plugin list", () => {
    const section = reportLiveSession(mockSession);
    expect(findLine(section, "plugins")).toContain("context7");
    expect(findLine(section, "plugins")).toContain("superpowers");
  });

  it("checks expected tools availability", () => {
    const section = reportLiveSession(mockSession, ["mcp__scholar__search", "mcp__missing__tool"]);
    const toolLines = section.lines.filter(
      (l) => l.indent === 1 && (l.value.includes("available") || l.value.includes("NOT AVAILABLE")),
    );
    expect(toolLines.length).toBe(2);
    expect(toolLines[0].value).toContain("available");
    expect(toolLines[1].value).toContain("NOT AVAILABLE");
  });
});

describe("formatReport", () => {
  it("formats sections with titles", () => {
    const output = formatReport({
      sections: [
        { title: "Test", lines: [{ label: "key", value: "val" }] },
      ],
    });
    expect(output).toContain("Test:");
    expect(output).toContain("key: val");
  });

  it("handles indented lines", () => {
    const output = formatReport({
      sections: [
        {
          title: "Test",
          lines: [
            { label: "parent", value: "val" },
            { label: "", value: "child", indent: 1 },
          ],
        },
      ],
    });
    expect(output).toContain("    child");
  });
});

describe("isInsideClaudeCode", () => {
  it("detects CLAUDECODE env var", () => {
    // We ARE inside claude code right now
    // This test verifies the function exists and returns a boolean
    const result = isInsideClaudeCode();
    expect(typeof result).toBe("boolean");
  });
});
