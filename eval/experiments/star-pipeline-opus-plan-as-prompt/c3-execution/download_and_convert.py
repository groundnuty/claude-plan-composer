#!/usr/bin/env python3
"""
download_and_convert.py — SRA download and FASTQ conversion script.

Implements the C3 Merged Plan for SRA data download and FASTQ conversion.
Orchestrates:
  Step 0 – idempotency check (S3 ls for output counts file)
  Step 1 – copy STAR index tarball from S3 to local scratch and extract
  Step 2 – download SRA file (prefer S3 open-data mirror; fall back to prefetch)
  Step 3 – convert SRA → FASTQ with fasterq-dump (--split-files, 4 threads)
  Step 4 – validate paired-end output; mark FAILED + exit 0 if single-end
  Step 5 – remove local SRA file/directory to free disk space

DynamoDB table "atlas-tracking" receives status updates throughout.
Errors in DynamoDB writes are non-fatal (logged as warnings).

Usage:
  python3 download_and_convert.py --tissue Kidney --s3-bucket my-bucket SRR12345678
  python3 download_and_convert.py --tissue Liver  --s3-bucket my-bucket SRR1 SRR2 SRR3
"""

import argparse
import json
import logging
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

# ─────────────────────────────────────────────────────────────────────────────
# Module-level path constants (may be overridden by --scratch CLI argument)
# ─────────────────────────────────────────────────────────────────────────────

SCRATCH_BASE: Path = Path("/scratch")
SRA_DIR:   Path = SCRATCH_BASE / "sra"
FASTQ_DIR: Path = SCRATCH_BASE / "fastq"
INDEX_DIR: Path = SCRATCH_BASE / "index"
TMP_DIR:   Path = SCRATCH_BASE / "tmp"

# Public SRA open-data S3 mirror — avoids NCBI rate limiting entirely.
# Newly deposited accessions may lag 1-2 days before appearing here.
SRA_S3_PUBLIC = "s3://sra-pub-run-odp/sra"

# Verbatim from spec: 30 GiB STAR index tarball size hint for aws s3 cp.
STAR_INDEX_EXPECTED_SIZE = 32_212_254_720  # bytes

DYNAMO_TABLE = "atlas-tracking"

# fasterq-dump thread count (-e flag).  Spec hardcodes 4.
FASTERQ_THREADS = 4

# ─────────────────────────────────────────────────────────────────────────────
# Logging
# ─────────────────────────────────────────────────────────────────────────────

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%dT%H:%M:%SZ",
)
log = logging.getLogger(__name__)


# ─────────────────────────────────────────────────────────────────────────────
# Generic subprocess helper
# ─────────────────────────────────────────────────────────────────────────────

def run(cmd: list[str], check: bool = True, **kwargs) -> subprocess.CompletedProcess:
    """Run *cmd*, stream its output to the terminal, and return the result."""
    log.info("Running: %s", " ".join(cmd))
    return subprocess.run(cmd, check=check, **kwargs)


# ─────────────────────────────────────────────────────────────────────────────
# DynamoDB helper
# ─────────────────────────────────────────────────────────────────────────────

def dynamo_update_status(
    sra_id: str,
    status: str,
    error_message: str | None = None,
) -> None:
    """
    Write a job status update to the atlas-tracking DynamoDB table.

    Uses a conditional expression to prevent overwriting a COMPLETE record
    with an in-progress status, guarding against Batch retry race conditions.
    Spec: ConditionExpression: attribute_not_exists(job_status) OR job_status <> :complete

    DynamoDB failures are non-fatal: a warning is logged and execution continues.
    Assumption: losing a status update is preferable to aborting the job mid-flight.
    """
    ts = datetime.now(timezone.utc).isoformat()

    update_expr = "SET job_status = :s"
    attr_values: dict = {":s": {"S": status}, ":complete": {"S": "COMPLETE"}}

    if error_message:
        update_expr += ", error_message = :e"
        attr_values[":e"] = {"S": error_message}

    # Record timestamps per the DynamoDB schema in the spec.
    if status in ("DOWNLOADING", "ALIGNING"):
        update_expr += ", started_at = :t"
        attr_values[":t"] = {"S": ts}
    elif status == "COMPLETE":
        update_expr += ", completed_at = :t"
        attr_values[":t"] = {"S": ts}

    cmd = [
        "aws", "dynamodb", "update-item",
        "--table-name", DYNAMO_TABLE,
        "--key", json.dumps({"sra_id": {"S": sra_id}}),
        "--update-expression", update_expr,
        "--expression-attribute-values", json.dumps(attr_values),
        # Prevent overwriting COMPLETE record; attribute_not_exists handles new items.
        "--condition-expression",
        "attribute_not_exists(job_status) OR job_status <> :complete",
    ]

    try:
        run(cmd)
    except subprocess.CalledProcessError as exc:
        log.warning("DynamoDB update failed (non-fatal): %s", exc)


# ─────────────────────────────────────────────────────────────────────────────
# Pipeline steps
# ─────────────────────────────────────────────────────────────────────────────

def check_idempotency(sra_id: str, tissue: str, s3_bucket: str) -> bool:
    """
    Step 0 — Idempotency check.

    Queries S3 for the final output file (ReadsPerGene counts table).
    Returns True when the output already exists so the caller can exit early.
    This prevents duplicate work when AWS Batch retries overlap.
    """
    output_key = f"s3://{s3_bucket}/counts/{tissue}/{sra_id}_ReadsPerGene.out.tab"
    result = run(["aws", "s3", "ls", output_key], check=False)
    if result.returncode == 0:
        log.info("Output already exists on S3 (%s). Skipping.", output_key)
        return True
    return False


def copy_star_index(s3_bucket: str) -> None:
    """
    Step 1 — Copy STAR index tarball from S3 to /scratch/index/ and extract.

    Expected duration: ~60 seconds (verbatim from spec).
    The --expected-size hint allows aws s3 cp to verify download integrity.
    Skips the download if the extracted index is already present (Batch retry
    on the same instance should not re-download the index).

    Assumption: the extracted STAR index always contains a file named 'SAindex';
    its presence is used as the skip marker.
    """
    index_marker = INDEX_DIR / "SAindex"
    if index_marker.exists():
        log.info("STAR index already present locally, skipping download.")
        return

    INDEX_DIR.mkdir(parents=True, exist_ok=True)
    tarball = INDEX_DIR / "star_index.tar"

    run([
        "aws", "s3", "cp",
        f"s3://{s3_bucket}/index/star_index.tar",
        str(tarball),
        "--expected-size", str(STAR_INDEX_EXPECTED_SIZE),
    ])
    run(["tar", "xf", str(tarball), "-C", str(INDEX_DIR)])
    # Remove the tarball immediately to reclaim ~30 GiB of scratch space.
    tarball.unlink(missing_ok=True)


def download_sra(sra_id: str) -> Path:
    """
    Step 2 — Download the SRA file for *sra_id*.

    Primary path:   direct S3 copy from sra-pub-run-odp (no NCBI rate limiting,
                    no AWS credentials required via --no-sign-request).
    Fallback path:  NCBI prefetch (used for accessions not yet mirrored to S3,
                    which may lag 1-2 days after initial deposit).

    Error handling:
      - HTTP 404 / non-zero exit from aws s3 cp → fall through to prefetch.
      - Both paths fail → CalledProcessError propagates to the caller, which
        marks the sample FAILED in DynamoDB and returns exit code 1.

    Returns the local Path to the downloaded .sra file.
    """
    SRA_DIR.mkdir(parents=True, exist_ok=True)
    sra_path = SRA_DIR / f"{sra_id}.sra"

    if sra_path.exists():
        log.info("SRA file already present locally: %s", sra_path)
        return sra_path

    # ── Primary: S3 open-data mirror ─────────────────────────────────────────
    s3_src = f"{SRA_S3_PUBLIC}/{sra_id}/{sra_id}"
    result = run(
        ["aws", "s3", "cp", s3_src, str(sra_path), "--no-sign-request"],
        check=False,
    )

    if result.returncode == 0:
        return sra_path

    log.warning(
        "S3 copy failed for %s (returncode=%d). "
        "Falling back to NCBI prefetch (subject to rate limiting).",
        sra_id, result.returncode,
    )
    # Remove any partial download before the fallback attempt.
    sra_path.unlink(missing_ok=True)

    # ── Fallback: NCBI prefetch ───────────────────────────────────────────────
    run([
        "prefetch", sra_id,
        "--max-size", "35G",
        "-O", str(SRA_DIR),
    ])

    # prefetch may save the file as SRA_DIR/<sra_id>/<sra_id>.sra (nested layout)
    # or directly as SRA_DIR/<sra_id>.sra (flat layout).
    # Assumption: we check both locations and use whichever exists.
    nested_path = SRA_DIR / sra_id / f"{sra_id}.sra"
    if nested_path.exists():
        return nested_path
    if sra_path.exists():
        return sra_path

    # If neither path exists, raise so the caller can handle the failure.
    raise FileNotFoundError(
        f"prefetch completed without error but {sra_id}.sra not found in "
        f"{SRA_DIR} or {nested_path.parent}"
    )


def convert_to_fastq(sra_path: Path) -> None:
    """
    Step 3 — Convert the SRA file to FASTQ using fasterq-dump.

    fasterq-dump replaces the older fastq-dump for a 3-10× speedup.
    Trade-off: it requires more temporary disk space (written to TMP_DIR).

    Flags used (verbatim from spec):
      --split-files  produce separate _1.fastq / _2.fastq for paired reads
      -O             output directory
      -t             temp directory
      -e 4           use 4 threads

    Error handling:
      - Disk-full (ENOSPC) typically causes a non-zero exit code.
        Assumption: we cannot distinguish ENOSPC from other errors purely by
        exit code in Python; we log and propagate the CalledProcessError so
        the caller marks the sample FAILED permanently (Batch retry config
        maps exit codes other than 0 and 137 to EXIT, not RETRY).
    """
    FASTQ_DIR.mkdir(parents=True, exist_ok=True)
    TMP_DIR.mkdir(parents=True, exist_ok=True)

    run([
        "fasterq-dump", str(sra_path),
        "--split-files",
        "-O", str(FASTQ_DIR),
        "-t", str(TMP_DIR),
        "-e", str(FASTERQ_THREADS),
    ])


def validate_paired_end(sra_id: str) -> bool:
    """
    Step 4 — Validate that fasterq-dump produced the expected paired-end files.

    Returns True if both {sra_id}_1.fastq and {sra_id}_2.fastq exist.
    A False return indicates a single-end sample that was incorrectly labeled
    as paired-end in SRA metadata (~1% of GTEx samples per spec).
    """
    r1 = FASTQ_DIR / f"{sra_id}_1.fastq"
    r2 = FASTQ_DIR / f"{sra_id}_2.fastq"
    return r1.exists() and r2.exists()


def cleanup_sra(sra_id: str) -> None:
    """
    Step 5 — Remove the local SRA file and any prefetch subdirectory.

    Frees disk space before (or in lieu of) subsequent STAR alignment.
    Mirrors the spec's: rm -rf /scratch/sra/${SRA_ID}*
    """
    for candidate in [
        SRA_DIR / f"{sra_id}.sra",   # flat layout from direct S3 copy
        SRA_DIR / sra_id,            # nested directory created by prefetch
    ]:
        if candidate.is_dir():
            shutil.rmtree(candidate, ignore_errors=True)
            log.info("Removed directory: %s", candidate)
        elif candidate.exists():
            candidate.unlink()
            log.info("Removed file: %s", candidate)


# ─────────────────────────────────────────────────────────────────────────────
# Main orchestrator
# ─────────────────────────────────────────────────────────────────────────────

def process_sample(sra_id: str, tissue: str, s3_bucket: str) -> int:
    """
    Run the full download-and-convert pipeline for a single SRA sample.

    Returns:
      0  — success (FASTQs ready in FASTQ_DIR) or skipped (idempotent / single-end)
      1  — unrecoverable error; sample marked FAILED in DynamoDB

    Exit-code contract (matches Batch retryStrategy in spec):
      0   → Batch does NOT retry  (success or known data issue)
      1   → Batch does NOT retry  (application error; not transient)
      137 → Batch DOES retry once (OOM kill)
      Host EC2* → Batch DOES retry (Spot interruption, handled by Batch itself)
    """

    # ── Step 0: idempotency ──────────────────────────────────────────────────
    if check_idempotency(sra_id, tissue, s3_bucket):
        return 0

    # ── Step 1: STAR index ───────────────────────────────────────────────────
    log.info("[%s] Step 1 — Copying STAR index from S3…", sra_id)
    try:
        copy_star_index(s3_bucket)
    except subprocess.CalledProcessError as exc:
        log.error("[%s] STAR index download failed: %s", sra_id, exc)
        dynamo_update_status(sra_id, "FAILED", error_message="star_index_download_failed")
        return 1

    # ── Step 2: download SRA ─────────────────────────────────────────────────
    log.info("[%s] Step 2 — Downloading SRA file…", sra_id)
    dynamo_update_status(sra_id, "DOWNLOADING")
    try:
        sra_path = download_sra(sra_id)
    except (subprocess.CalledProcessError, FileNotFoundError) as exc:
        log.error("[%s] SRA download failed: %s", sra_id, exc)
        dynamo_update_status(sra_id, "FAILED", error_message="sra_download_failed")
        return 1

    # ── Step 3: fasterq-dump ─────────────────────────────────────────────────
    log.info("[%s] Step 3 — Converting SRA → FASTQ (fasterq-dump)…", sra_id)
    try:
        convert_to_fastq(sra_path)
    except subprocess.CalledProcessError as exc:
        log.error("[%s] fasterq-dump failed: %s", sra_id, exc)
        dynamo_update_status(sra_id, "FAILED", error_message="fasterq_dump_failed")
        return 1

    # ── Step 4: paired-end validation ────────────────────────────────────────
    log.info("[%s] Step 4 — Validating paired-end FASTQ output…", sra_id)
    if not validate_paired_end(sra_id):
        log.error(
            "[%s] Expected paired-end files not found "
            "(possible single-end sample incorrectly labeled in SRA metadata). "
            "Flagging as FAILED and skipping.",
            sra_id,
        )
        # DynamoDB update mirrors the bash spec's aws dynamodb update-item call exactly.
        dynamo_update_status(sra_id, "FAILED", error_message="single_end_detected")
        # Exit 0: this is a permanent data issue, not a transient error.
        # The Batch retry config maps exit 0 → EXIT (no retry), which is correct here.
        return 0

    # ── Step 5: cleanup SRA ──────────────────────────────────────────────────
    log.info("[%s] Step 5 — Removing local SRA file to free disk space…", sra_id)
    cleanup_sra(sra_id)

    log.info(
        "[%s] Download and FASTQ conversion complete. "
        "FASTQs are in %s. "
        # Assumption: STAR alignment is a subsequent step not implemented here;
        # the spec's architecture section describes it as part of the same
        # container invocation, but the bash snippet ends after SRA cleanup.
        # DynamoDB status remains DOWNLOADING until the alignment wrapper
        # (caller of this script) sets it to ALIGNING / COMPLETE.
        "STAR alignment (not implemented in this script) should follow.",
        sra_id, FASTQ_DIR,
    )
    return 0


# ─────────────────────────────────────────────────────────────────────────────
# CLI
# ─────────────────────────────────────────────────────────────────────────────

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="download_and_convert",
        description=(
            "Download SRA data and convert to FASTQ format. "
            "Implements C3 Merged Plan pipeline steps 0-5 "
            "(idempotency check → STAR index → SRA download → "
            "fasterq-dump → paired-end validation → cleanup)."
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument(
        "sra_ids",
        nargs="+",
        metavar="SRA_ID",
        help="One or more SRA accession IDs (e.g. SRR12345678).",
    )
    parser.add_argument(
        "--tissue",
        required=True,
        help=(
            "Tissue label used for the S3 output path "
            "(s3://BUCKET/counts/TISSUE/...) and DynamoDB tracking."
        ),
    )
    parser.add_argument(
        "--s3-bucket",
        required=True,
        dest="s3_bucket",
        help="S3 bucket name (without s3:// prefix) for outputs and the STAR index tarball.",
    )
    parser.add_argument(
        "--scratch",
        default="/scratch",
        metavar="DIR",
        help=(
            "Base scratch directory for all temporary files "
            "(sra/, fastq/, index/, tmp/ subdirs). Default: /scratch"
        ),
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    # Override module-level path globals when --scratch is specified.
    # Assumption: mutating module globals is simpler than threading a config
    # object through every helper function; acceptable for a single-process script.
    global SCRATCH_BASE, SRA_DIR, FASTQ_DIR, INDEX_DIR, TMP_DIR
    SCRATCH_BASE = Path(args.scratch)
    SRA_DIR   = SCRATCH_BASE / "sra"
    FASTQ_DIR = SCRATCH_BASE / "fastq"
    INDEX_DIR = SCRATCH_BASE / "index"
    TMP_DIR   = SCRATCH_BASE / "tmp"

    overall_exit_code = 0
    for sra_id in args.sra_ids:
        log.info("══════════════ Processing %s ══════════════", sra_id)
        exit_code = process_sample(sra_id, args.tissue, args.s3_bucket)
        if exit_code != 0:
            log.error("Sample %s finished with exit code %d.", sra_id, exit_code)
            overall_exit_code = exit_code
        # Continue processing remaining accession IDs even after a failure,
        # so a batch of IDs is not entirely abandoned due to one bad sample.

    return overall_exit_code


if __name__ == "__main__":
    sys.exit(main())
