import type { VerifyGateResult, VerifyResult } from "../types/evaluation.js";
import { RetentionReportSchema } from "../types/retention-report.js";
import type { RetentionReport } from "../types/retention-report.js";

// ---------------------------------------------------------------------------
// Valid gate names
// ---------------------------------------------------------------------------

const VALID_GATES = [
  "consistency",
  "completeness",
  "actionability",
  "factual_accuracy",
] as const;
type GateName = (typeof VALID_GATES)[number];

// ---------------------------------------------------------------------------
// Internal raw type
// ---------------------------------------------------------------------------

interface RawGate {
  readonly gate: unknown;
  readonly pass: unknown;
  readonly findings: unknown;
}

interface RawVerifyResponse {
  readonly gates: readonly RawGate[];
  readonly report: string;
}

// ---------------------------------------------------------------------------
// JSON extraction helpers
// ---------------------------------------------------------------------------

/** Extract JSON text from markdown code fences or raw brace matching */
function extractJsonText(text: string): string {
  // Try ```json ... ``` or ``` ... ``` fences first
  const fenceMatch = text.match(/```(?:json)?\s*\n([\s\S]*?)\n```/);
  if (fenceMatch) {
    return fenceMatch[1]!.trim();
  }

  // Fall back: find the first `{` and matching closing `}`
  const start = text.indexOf("{");
  if (start === -1) {
    throw new Error("parseVerifyResponse: no JSON object found in text");
  }

  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];

    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }

  throw new Error("parseVerifyResponse: unmatched braces in text");
}

// ---------------------------------------------------------------------------
// Normalisation helpers
// ---------------------------------------------------------------------------

/** Normalise a gate name to lowercase and validate it is one of the 3 known gates */
function normaliseGateName(raw: unknown): GateName {
  if (typeof raw !== "string") {
    throw new Error(
      `parseVerifyResponse: gate name must be a string, got ${typeof raw}`,
    );
  }
  const lower = raw.toLowerCase();
  if (!VALID_GATES.includes(lower as GateName)) {
    throw new Error(
      `parseVerifyResponse: unknown gate name "${raw}"; expected one of ${VALID_GATES.join(", ")}`,
    );
  }
  return lower as GateName;
}

/**
 * Normalise the `findings` field: accept either a string (wraps in array)
 * or an array of strings.
 */
function normaliseFindings(raw: unknown): readonly string[] {
  if (typeof raw === "string") {
    return [raw];
  }
  if (Array.isArray(raw)) {
    return raw as readonly string[];
  }
  throw new Error(
    `parseVerifyResponse: "findings" must be a string or array, got ${typeof raw}`,
  );
}

// ---------------------------------------------------------------------------
// Parsing and validation
// ---------------------------------------------------------------------------

/**
 * Some Opus runs (esp. on dense paper plans) emit an "alt schema" where each
 * gate is a top-level key (CONSISTENCY, COMPLETENESS, …) instead of an array
 * under "gates". Convert it back to the documented shape so downstream code
 * stays stable. The findings can also be a list of structured objects with
 * `severity`/`id`/`location`/`description` — flatten to a single string.
 */
function tryConvertAltSchema(
  obj: Record<string, unknown>,
): RawVerifyResponse | null {
  const gateKeys = VALID_GATES.map((g) => g.toUpperCase());
  const matches = gateKeys.filter((k) => k in obj);
  // Need at least 2 gate-keyed entries to be confident this is the alt shape
  if (matches.length < 2) return null;

  const gates: RawGate[] = [];
  for (const key of gateKeys) {
    const entry = obj[key] as Record<string, unknown> | undefined;
    if (!entry) {
      // Fail-closed for missing gates. The verify step is the quality gate
      // before merge acceptance — a partial response (gates 2/4 present) must
      // not become an overall PASS because the other gates were never
      // evaluated by the LLM.
      gates.push({
        gate: key.toLowerCase(),
        pass: false,
        findings: "gate not evaluated by LLM (missing from response)",
      });
      continue;
    }
    const verdict = String(
      (entry["verdict"] as string | undefined) ?? "PASS",
    ).toUpperCase();

    const rawFindings = entry["findings"];
    let findings: string;
    if (Array.isArray(rawFindings)) {
      findings = rawFindings
        .map((f) => {
          if (typeof f === "string") return f;
          if (f && typeof f === "object") {
            const fo = f as Record<string, unknown>;
            const sev = (fo["severity"] as string) ?? "";
            const fid = (fo["id"] as string) ?? "";
            const loc =
              (fo["location"] as string) ?? (fo["source_plan"] as string) ?? "";
            const desc = (fo["description"] as string) ?? "";
            return `[${sev}] ${fid} (${loc}) - ${desc}`;
          }
          return String(f);
        })
        .join("\n\n");
    } else {
      findings = (rawFindings as string | undefined) ?? "";
    }

    const notes = entry["notes"] as string | undefined;
    if (notes) {
      findings = findings
        ? `${findings}\n\nNOTES: ${notes}`
        : `NOTES: ${notes}`;
    }

    gates.push({
      gate: key.toLowerCase(),
      pass: verdict === "PASS",
      findings,
    });
  }

  // Synthesize a brief report
  const passed = gates.filter((g) => g.pass === true).length;
  const report = `${passed}/${gates.length} gates passed (recovered from alt schema). ${gates
    .map((g) => `${String(g.gate)}=${g.pass ? "PASS" : "FAIL"}`)
    .join(", ")}`;

  return { gates, report };
}

/** Parse and validate the top-level raw object */
function parseRawResponse(obj: Record<string, unknown>): RawVerifyResponse {
  // Tolerate the "alt schema" some Opus runs produce: each gate as a
  // top-level uppercase key (CONSISTENCY: { verdict, findings: [...] }) instead
  // of an array under "gates". Convert before strict validation.
  if (!("gates" in obj)) {
    const recovered = tryConvertAltSchema(obj);
    if (recovered) return recovered;
    throw new Error('parseVerifyResponse: missing required field "gates"');
  }
  if (!("report" in obj)) {
    throw new Error('parseVerifyResponse: missing required field "report"');
  }

  if (!Array.isArray(obj["gates"])) {
    throw new Error('parseVerifyResponse: "gates" must be an array');
  }

  return {
    gates: obj["gates"] as readonly RawGate[],
    report: obj["report"] as string,
  };
}

/** Convert raw gate entries to typed VerifyGateResult values */
function buildGateResults(
  rawGates: readonly RawGate[],
): readonly VerifyGateResult[] {
  return rawGates.map((raw, idx) => {
    const gate = normaliseGateName(raw.gate);

    if (typeof raw.pass !== "boolean") {
      throw new Error(
        `parseVerifyResponse: gates[${idx}].pass must be a boolean, got ${typeof raw.pass}`,
      );
    }

    const findings = normaliseFindings(raw.findings);

    return { gate, pass: raw.pass, findings };
  });
}

// ---------------------------------------------------------------------------
// parseVerifyResponse (public API)
// ---------------------------------------------------------------------------

/**
 * Parse LLM response text into a structured VerifyResult.
 *
 * - Extracts JSON from markdown code fences when present.
 * - Falls back to raw `{...}` brace matching.
 * - Normalises gate names to lowercase.
 * - Normalises `findings` to `string[]` regardless of whether the LLM
 *   returned a string or an array.
 * - Computes the overall `pass` by checking that every gate passes
 *   (ignores any `pass` field in the raw JSON).
 *
 * @throws if JSON is invalid, missing required fields, or fields have unexpected types.
 */
export function parseVerifyResponse(text: string): VerifyResult {
  const jsonText = extractJsonText(text);

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`parseVerifyResponse: invalid JSON — ${String(err)}`, {
      cause: err,
    });
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("parseVerifyResponse: expected a JSON object at top level");
  }

  const obj = parsed as Record<string, unknown>;
  const raw = parseRawResponse(obj);
  const gates = buildGateResults(raw.gates);

  // Overall pass is true only when ALL gates pass
  const pass = gates.every((g) => g.pass);

  return { gates, pass, report: raw.report };
}

// ---------------------------------------------------------------------------
// parseRetentionResponse (Gate 5 — I12)
// ---------------------------------------------------------------------------

/**
 * Parse LLM response text into a RetentionReport for Gate 5.
 *
 * Reuses `extractJsonText()` for JSON extraction from markdown fences,
 * then validates with `RetentionReportSchema.parse()`.
 *
 * @throws if JSON is invalid or does not match the RetentionReport schema.
 */
export function parseRetentionResponse(text: string): RetentionReport {
  const jsonText = extractJsonText(text);

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`parseRetentionResponse: invalid JSON — ${String(err)}`, {
      cause: err,
    });
  }

  return RetentionReportSchema.parse(parsed);
}
