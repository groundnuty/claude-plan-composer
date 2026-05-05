/**
 * Iteration archiving for verify + pre-mortem outputs.
 *
 * On each `cpc verify` invocation, before writing fresh artifacts, move any
 * pre-existing verify/pre-mortem outputs into a numbered `verify-iter-N/`
 * subdirectory so prior runs are preserved for provenance and comparison.
 *
 * Design notes:
 * - Always-on, no flag needed. The blast radius of accidentally clobbering
 *   a verify result on a paper plan is much higher than the cost of a small
 *   archive folder.
 * - Numbered (not timestamped) to keep paths stable and scriptable.
 * - Archive snapshot includes the merged plan + critique + refinement log
 *   alongside the verify outputs, so a finding ("§4.1 Para 2 contradicts...")
 *   can always be reconciled with the exact plan it was about.
 * - Each archive folder gets `iter-meta.json` with iteration number, archive
 *   timestamp, merged-plan size, verify pass/fail summary, cpc version. Lets
 *   you grep across iterations for "show runs where verify passed".
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  VERSION,
  GIT_DESCRIBE,
  GIT_DIRTY,
} from "../generated/version.js";

/** Files moved into the archive (if they exist in the run dir). */
const VERIFY_OUTPUTS = [
  "verification-report.json",
  "verify-session.ndjson",
  "pre-mortem.md",
  "pre-mortem.json",
  "pre-mortem-session.ndjson",
  "retention-verify-session.ndjson",
] as const;

/** Files copied (snapshot, NOT moved) for provenance. */
const PROVENANCE_SNAPSHOTS = [
  "merged-plan.md",
  "merged-plan-critique.md",
  "merged-plan-refinement.md",
  "merged-plan-pre-refine.md",
] as const;

/** Match the pattern verify-iter-<positive-integer>. */
const ITER_DIR_RE = /^verify-iter-(\d+)$/;

interface IterMeta {
  readonly iteration: number;
  readonly archivedAt: string;
  readonly cpcVersion: string;
  readonly cpcGitDescribe: string;
  readonly cpcGitDirty: boolean;
  readonly mergedPlanBytes: number | null;
  readonly priorVerifyPass: boolean | null;
  readonly priorVerifyFailedGates: readonly string[] | null;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function nextIterNumber(runDir: string): Promise<number> {
  const entries = await fs.readdir(runDir, { withFileTypes: true });
  let maxN = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const m = entry.name.match(ITER_DIR_RE);
    if (m) {
      const n = parseInt(m[1]!, 10);
      if (!Number.isNaN(n) && n > maxN) maxN = n;
    }
  }
  return maxN + 1;
}

/** Read and summarize the prior verification report (best-effort). */
async function readPriorVerifySummary(
  runDir: string,
): Promise<{ pass: boolean | null; failedGates: readonly string[] | null }> {
  const reportPath = path.join(runDir, "verification-report.json");
  try {
    const raw = await fs.readFile(reportPath, "utf-8");
    const data = JSON.parse(raw) as {
      pass?: boolean;
      gates?: { gate: string; pass: boolean }[];
    };
    const failed =
      data.gates
        ?.filter((g) => g.pass === false)
        .map((g) => g.gate)
        .slice() ?? null;
    return { pass: data.pass ?? null, failedGates: failed };
  } catch {
    return { pass: null, failedGates: null };
  }
}

/**
 * If the run dir contains any prior verify/pre-mortem artifacts, archive them
 * to the next available `verify-iter-N/` subdir. No-op if nothing to archive.
 *
 * Returns the archive path that was created, or `null` if there was nothing
 * to archive (a fresh run dir).
 */
export async function archivePriorVerifyOutputs(
  runDir: string,
): Promise<string | null> {
  // Detect anything worth archiving
  const presentOutputs: string[] = [];
  for (const name of VERIFY_OUTPUTS) {
    if (await fileExists(path.join(runDir, name))) {
      presentOutputs.push(name);
    }
  }
  if (presentOutputs.length === 0) {
    return null;
  }

  const iter = await nextIterNumber(runDir);
  const archiveDir = path.join(runDir, `verify-iter-${iter}`);
  await fs.mkdir(archiveDir, { recursive: true });

  // Move verify outputs (these would otherwise be overwritten)
  for (const name of presentOutputs) {
    const from = path.join(runDir, name);
    const to = path.join(archiveDir, name);
    await fs.rename(from, to);
  }

  // Snapshot provenance files (copy, don't move — the next verify run
  // verifies the same merged plan unless someone edited it between runs)
  for (const name of PROVENANCE_SNAPSHOTS) {
    const from = path.join(runDir, name);
    if (!(await fileExists(from))) continue;
    const to = path.join(archiveDir, name);
    try {
      await fs.copyFile(from, to);
    } catch {
      // best-effort — provenance snapshot failure shouldn't abort the run
    }
  }

  // Compute metadata
  let mergedPlanBytes: number | null = null;
  try {
    const stat = await fs.stat(path.join(archiveDir, "merged-plan.md"));
    mergedPlanBytes = stat.size;
  } catch {
    // no merged plan in snapshot — leave null
  }
  const priorSummary = await readPriorVerifySummary(archiveDir);

  const meta: IterMeta = {
    iteration: iter,
    archivedAt: new Date().toISOString(),
    cpcVersion: VERSION,
    cpcGitDescribe: GIT_DESCRIBE,
    cpcGitDirty: GIT_DIRTY,
    mergedPlanBytes,
    priorVerifyPass: priorSummary.pass,
    priorVerifyFailedGates: priorSummary.failedGates,
  };
  await fs.writeFile(
    path.join(archiveDir, "iter-meta.json"),
    JSON.stringify(meta, null, 2),
  );

  return archiveDir;
}
