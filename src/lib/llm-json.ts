/**
 * Shared helpers for extracting JSON from LLM responses.
 *
 * LLMs return JSON in three common shapes:
 *   1) wrapped in ```json …``` fences
 *   2) wrapped in bare ``` …``` fences
 *   3) embedded inline with prose before/after
 *
 * This module centralizes the parsing so the project has a single
 * battle-tested implementation instead of six near-identical copies.
 */

/**
 * Extract a JSON object body from arbitrary LLM text.
 *
 * Strategy:
 *   1. Match a ```json fenced block (or bare ``` fence) — return its body
 *   2. Otherwise, find the first `{` and use a depth-tracking scanner that
 *      ignores braces inside JSON string literals (with escape handling)
 *      to find the matching closing `}`
 *
 * The depth scanner is the robust variant — it handles nested objects and
 * brace-containing strings that the naive indexOf/lastIndexOf approach
 * gets wrong.
 *
 * @param text   Raw LLM response text
 * @param parser Optional caller name used in error messages
 * @throws Error with the parser name if no JSON object is found
 */
export function extractJsonText(
  text: string,
  parser = "extractJsonText",
): string {
  // Tolerant of both ```json\n{...}\n``` and ```{...}``` (no leading/trailing newline)
  const fenceMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  if (fenceMatch && fenceMatch[1] !== undefined) {
    const inner = fenceMatch[1].trim();
    if (inner.length > 0) return inner;
  }

  const start = text.indexOf("{");
  if (start === -1) {
    throw new Error(`${parser}: no JSON object found in text`);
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

  throw new Error(`${parser}: unmatched braces in text`);
}

/**
 * Convenience: extract and JSON.parse in one call. The result is `unknown`
 * because LLM output is untrusted — callers should validate with Zod or
 * targeted type guards.
 */
export function parseJsonFromLlm(
  text: string,
  parser = "parseJsonFromLlm",
): unknown {
  return JSON.parse(extractJsonText(text, parser));
}
