#!/usr/bin/env python3
"""
download_and_convert.py

Downloads SRA data using prefetch and converts to paired-end FASTQ via fasterq-dump,
compresses with pigz, uploads to S3, and records a JSON status object.

Follows the C0 Baseline Plan — Stage 1: Download and Convert specification exactly.
"""

import argparse
import json
import logging
import os
import subprocess
import sys
import time
from pathlib import Path

# ---------------------------------------------------------------------------
# Constants — taken directly from the specification
# ---------------------------------------------------------------------------

SCRATCH_DIR = os.environ.get("SCRATCH", "/scratch")
THREADS = 6  # spec: --threads 6 / pigz -p 6
MAX_SRA_SIZE = "35G"  # spec: prefetch --max-size 35G
S3_FASTQ_BUCKET = "s3://atlas-pipeline-fastq"
S3_LOGS_BUCKET = "s3://atlas-pipeline-logs"

# Error-handling parameters from the spec's failure-mode table.
# Assumption: "up to 3 attempts" means 1 initial + 2 retries = 3 total tries.
MAX_RETRIES = 3
# Assumption: "exponential backoff" base is 30 s (30, 60, 120 s between attempts).
BACKOFF_BASE_SECONDS = 30

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    stream=sys.stderr,
)
log = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def run(cmd: list[str], check: bool = True, **kwargs) -> subprocess.CompletedProcess:
    """Run a subprocess command, streaming output to stderr for visibility."""
    log.info("Running: %s", " ".join(cmd))
    return subprocess.run(cmd, check=check, **kwargs)


def prefetch(srr_id: str, scratch: str) -> Path:
    """
    Step 1 — Download the compressed .sra file to scratch.

    Returns the expected .sra file path so callers can verify it exists.
    """
    run([
        "prefetch",
        "--max-size", MAX_SRA_SIZE,
        "--output-directory", scratch,
        srr_id,
    ])
    sra_path = Path(scratch) / srr_id / f"{srr_id}.sra"
    return sra_path


def fasterq_dump(srr_id: str, sra_path: Path, scratch: str) -> tuple[Path, Path]:
    """
    Step 2 — Convert the .sra file to paired-end FASTQ files.

    Returns paths to the two uncompressed FASTQ files.
    Assumption: the output files are named <SRR_ID>_1.fastq and <SRR_ID>_2.fastq
    (fasterq-dump default for paired-end data with --split-files).
    """
    fastq_dir = Path(scratch) / "fastq"
    tmp_dir = Path(scratch) / "tmp"
    fastq_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir.mkdir(parents=True, exist_ok=True)

    run([
        "fasterq-dump",
        "--split-files",
        "--threads", str(THREADS),
        "--temp", str(tmp_dir),
        "--outdir", str(fastq_dir),
        str(sra_path),
    ])

    r1 = fastq_dir / f"{srr_id}_1.fastq"
    r2 = fastq_dir / f"{srr_id}_2.fastq"
    return r1, r2


def compress_fastq(fastq_path: Path) -> Path:
    """
    Step 3 — Compress a FASTQ file in-place with pigz.

    Returns the path to the resulting .fastq.gz file.
    """
    run(["pigz", "-p", str(THREADS), str(fastq_path)])
    return fastq_path.with_suffix(".fastq.gz")


def upload_to_s3(local_path: Path, srr_id: str) -> None:
    """Step 4 — Upload a file to the S3 FASTQ bucket under the SRR prefix."""
    s3_dest = f"{S3_FASTQ_BUCKET}/{srr_id}/{local_path.name}"
    run(["aws", "s3", "cp", str(local_path), s3_dest])


def record_success(srr_id: str) -> None:
    """
    Step 5 — Write a JSON success record to S3 logs.

    Assumption: the JSON is piped via stdin to 'aws s3 cp -' exactly as in
    the spec shell snippet.
    """
    status_json = json.dumps({
        "sample": srr_id,
        "stage": "download",
        "status": "success",
    })
    s3_dest = f"{S3_LOGS_BUCKET}/{srr_id}/download_status.json"
    run(
        ["aws", "s3", "cp", "-", s3_dest],
        input=status_json.encode(),
    )


def record_failure(srr_id: str, reason: str) -> None:
    """
    Failure path — Write a JSON failure record to S3 logs.

    Spec says "mark sample as download_failed"; we mirror the success record
    format and write to the same log location so downstream stages can inspect it.
    Assumption: failure JSON uses the same schema as the success JSON with an
    additional 'error' field and status='download_failed'.
    """
    status_json = json.dumps({
        "sample": srr_id,
        "stage": "download",
        "status": "download_failed",
        "error": reason,
    })
    s3_dest = f"{S3_LOGS_BUCKET}/{srr_id}/download_status.json"
    try:
        run(
            ["aws", "s3", "cp", "-", s3_dest],
            input=status_json.encode(),
        )
    except subprocess.CalledProcessError:
        # Best-effort; don't shadow the original error.
        log.warning("Could not write failure status to S3 for %s", srr_id)


# ---------------------------------------------------------------------------
# Per-sample pipeline — with retry logic from the spec's error-handling table
# ---------------------------------------------------------------------------


def process_sample(srr_id: str, scratch: str) -> None:
    """
    Run the full download-and-convert pipeline for a single SRR accession.

    Retry policy (from spec):
    - prefetch failures      → AWS Batch auto-retry (here: up to MAX_RETRIES total,
                               exponential backoff).  "SRA file not found / withdrawn"
                               is detected as a non-retryable error via exit code 3
                               (prefetch convention); all other non-zero exits are retried.
    - fasterq-dump on corrupt → re-prefetch and retry the full sequence.
    - Disk space exhaustion   → logged; not retried here (needs larger volume).
    Assumption: distinguishing "withdrawn/not found" (exit 3) from transient
    network errors is the most practical interpretation of the spec table;
    other non-zero exit codes are treated as transient and retried.
    """
    last_error: Exception | None = None

    for attempt in range(1, MAX_RETRIES + 1):
        if attempt > 1:
            wait = BACKOFF_BASE_SECONDS * (2 ** (attempt - 2))  # 30, 60 s …
            log.info("Attempt %d/%d for %s — waiting %ds before retry",
                     attempt, MAX_RETRIES, srr_id, wait)
            time.sleep(wait)

        log.info("=== Attempt %d/%d: %s ===", attempt, MAX_RETRIES, srr_id)

        try:
            # Step 1 — prefetch
            sra_path = prefetch(srr_id, scratch)

        except subprocess.CalledProcessError as exc:
            # Spec: exit code 3 from prefetch signals "not found / withdrawn".
            # Assumption: treat returncode 3 as a permanent failure; skip retries.
            if exc.returncode == 3:
                reason = f"prefetch returned exit code 3 — sample may be withdrawn or not found"
                log.error("%s: %s", srr_id, reason)
                record_failure(srr_id, reason)
                return  # Do NOT retry; mark as failed and exit cleanly.

            log.warning("prefetch failed (exit %d) on attempt %d: %s",
                        exc.returncode, attempt, exc)
            last_error = exc
            continue  # Retry

        try:
            # Step 2 — fasterq-dump
            r1, r2 = fasterq_dump(srr_id, sra_path, scratch)

            # Step 3 — compress
            gz1 = compress_fastq(r1)
            gz2 = compress_fastq(r2)

            # Step 4 — upload
            upload_to_s3(gz1, srr_id)
            upload_to_s3(gz2, srr_id)

            # Step 5 — record success
            record_success(srr_id)
            log.info("SUCCESS: %s completed on attempt %d", srr_id, attempt)
            return  # Done — exit the retry loop

        except subprocess.CalledProcessError as exc:
            log.warning("Pipeline step failed (exit %d) on attempt %d: %s",
                        exc.returncode, attempt, exc)
            # Spec: "Disk space exhaustion" (I/O error) should not be retried here;
            # it needs a larger EBS volume.  errno 28 = ENOSPC.
            # Assumption: we detect it via the phrase in stderr or by checking errno;
            # since CalledProcessError doesn't carry errno directly we check stderr.
            stderr_text = (exc.stderr or b"").decode(errors="replace")
            if "No space left on device" in stderr_text or "ENOSPC" in stderr_text:
                reason = "Disk space exhausted — increase EBS volume size and retry"
                log.error("%s: %s", srr_id, reason)
                record_failure(srr_id, reason)
                return  # Not retryable without external intervention

            last_error = exc
            # Fall through to the next retry iteration (which will re-prefetch).

    # Exhausted all retries
    reason = f"Failed after {MAX_RETRIES} attempts. Last error: {last_error}"
    log.error("%s: %s", srr_id, reason)
    record_failure(srr_id, reason)
    # Re-raise so the process exits with a non-zero code (AWS Batch sees failure).
    raise RuntimeError(reason)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Download SRA data and convert to paired-end FASTQ. "
            "Implements Stage 1 of the atlas bioinformatics pipeline."
        )
    )
    parser.add_argument(
        "srr_ids",
        nargs="+",
        metavar="SRR_ID",
        help="One or more SRA run accession IDs (e.g. SRR1234567).",
    )
    parser.add_argument(
        "--scratch",
        default=SCRATCH_DIR,
        metavar="DIR",
        help=f"Scratch directory for temporary files. Default: {SCRATCH_DIR}",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    failed: list[str] = []

    for srr_id in args.srr_ids:
        try:
            process_sample(srr_id, args.scratch)
        except (RuntimeError, subprocess.CalledProcessError) as exc:
            log.error("FAILED: %s — %s", srr_id, exc)
            failed.append(srr_id)

    if failed:
        log.error("The following samples failed: %s", ", ".join(failed))
        sys.exit(1)


if __name__ == "__main__":
    main()
