"""
quality_filter Lambda

Applies the 3-gate quality filter after all Batch alignment jobs complete:

  Gate 1 — Job completion: sample must have job_status=COMPLETE in DynamoDB.
  Gate 2 — Mapping rate: STAR Log.final.out must show:
              - uniquely mapped reads % >= MAPPING_RATE_THRESHOLD (default 50%)
              - total input reads >= MIN_TOTAL_READS (default 1,000,000)
  Gate 3 — Outlier correlation: deferred to DESeq2 step which has the full
              count matrix. This Lambda handles Gates 1 and 2 only.
            ASSUMPTION: Gate 3 (Spearman correlation with tissue median) is
            executed inside the DESeq2 R script using the filtered manifest.

Writes a filtered manifest CSV to s3://<bucket>/manifests/<tissue>_filtered.csv.

Input event:
  {
    "tissue": "liver",
    "bucket": "star-atlas-output",
    "sra_ids": ["SRR1234567", ...]
  }

Output:
  {
    "tissue": "liver",
    "bucket": "star-atlas-output",
    "filtered_manifest_key": "manifests/liver_filtered.csv",
    "passing_count": 312,
    "total_count": 400,
    "sra_ids": ["SRR1234567", ...]
  }
"""

import csv
import io
import json
import logging
import os
from decimal import Decimal

import boto3

logger = logging.getLogger(__name__)
logger.setLevel(logging.INFO)

s3 = boto3.client("s3")
dynamodb = boto3.resource("dynamodb")

# Gate 2 thresholds
MAPPING_RATE_THRESHOLD = float(os.environ.get("MAPPING_RATE_THRESHOLD", "50.0"))
MIN_TOTAL_READS = int(os.environ.get("MIN_TOTAL_READS", "1000000"))


def parse_star_log(log_content: str) -> dict:
    """Parse STAR Log.final.out and return key QC metrics."""
    metrics = {}
    for line in log_content.splitlines():
        if "|" not in line:
            continue
        key, _, value = line.partition("|")
        key = key.strip()
        value = value.strip().rstrip("%")
        if key == "Uniquely mapped reads %":
            try:
                metrics["mapping_rate"] = float(value)
            except ValueError:
                pass
        elif key == "Number of input reads":
            try:
                metrics["total_reads"] = int(value)
            except ValueError:
                pass
    return metrics


def update_sample_status(table, sra_id: str, tissue: str, status: str, error_message: str = None):
    update_expr = "SET job_status = :s, tissue = :t"
    expr_vals = {":s": status, ":t": tissue}
    if error_message:
        update_expr += ", error_message = :e"
        expr_vals[":e"] = error_message[:1000]  # DynamoDB item size limit safety
    table.update_item(
        Key={"sra_id": sra_id},
        UpdateExpression=update_expr,
        ExpressionAttributeValues=expr_vals,
    )


def handler(event, context):
    tissue = event["tissue"]
    bucket = event["bucket"]
    sra_ids = event.get("sra_ids", [])

    table = dynamodb.Table(os.environ["DYNAMODB_TABLE"])

    passing = []
    excluded_gate1 = 0
    excluded_gate2_mapping = 0
    excluded_gate2_reads = 0

    for sra_id in sra_ids:
        # ── Gate 1: job must be COMPLETE ──────────────────────────────────
        resp = table.get_item(Key={"sra_id": sra_id})
        item = resp.get("Item", {})
        if item.get("job_status") != "COMPLETE":
            logger.warning("Gate1 fail: %s status=%s", sra_id, item.get("job_status"))
            update_sample_status(
                table, sra_id, tissue, "EXCLUDED",
                error_message=f"Gate1: job_status={item.get('job_status', 'MISSING')}",
            )
            excluded_gate1 += 1
            continue

        # ── Gate 2: parse STAR Log.final.out ──────────────────────────────
        log_key = f"outputs/{tissue}/{sra_id}/Log.final.out"
        try:
            obj = s3.get_object(Bucket=bucket, Key=log_key)
            log_content = obj["Body"].read().decode("utf-8")
            metrics = parse_star_log(log_content)
        except Exception as exc:
            logger.error("Cannot read STAR log for %s: %s", sra_id, exc)
            update_sample_status(
                table, sra_id, tissue, "EXCLUDED",
                error_message=f"Gate2: failed to read STAR log: {exc}",
            )
            excluded_gate2_mapping += 1
            continue

        mapping_rate = metrics.get("mapping_rate", 0.0)
        total_reads = metrics.get("total_reads", 0)

        if mapping_rate < MAPPING_RATE_THRESHOLD:
            logger.info("Gate2 fail (mapping): %s rate=%.1f%%", sra_id, mapping_rate)
            update_sample_status(
                table, sra_id, tissue, "EXCLUDED",
                error_message=f"Gate2: mapping_rate={mapping_rate:.1f}% < {MAPPING_RATE_THRESHOLD}%",
            )
            excluded_gate2_mapping += 1
            continue

        if total_reads < MIN_TOTAL_READS:
            logger.info("Gate2 fail (reads): %s reads=%d", sra_id, total_reads)
            update_sample_status(
                table, sra_id, tissue, "EXCLUDED",
                error_message=f"Gate2: total_reads={total_reads} < {MIN_TOTAL_READS}",
            )
            excluded_gate2_reads += 1
            continue

        # ── All gates passed — record QC metrics ──────────────────────────
        table.update_item(
            Key={"sra_id": sra_id},
            UpdateExpression="SET mapping_rate = :mr, total_reads = :tr",
            ExpressionAttributeValues={
                ":mr": Decimal(str(round(mapping_rate, 2))),
                ":tr": total_reads,
            },
        )
        passing.append(sra_id)

    logger.info(
        "tissue=%s total=%d passing=%d excluded_gate1=%d excluded_gate2=%d",
        tissue, len(sra_ids), len(passing),
        excluded_gate1, excluded_gate2_mapping + excluded_gate2_reads,
    )

    # Write filtered manifest to S3
    filtered_key = f"manifests/{tissue}_filtered.csv"
    csv_lines = ["sra_id"] + passing
    s3.put_object(
        Bucket=bucket,
        Key=filtered_key,
        Body="\n".join(csv_lines).encode("utf-8"),
        ContentType="text/csv",
    )

    return {
        "tissue": tissue,
        "bucket": bucket,
        "filtered_manifest_key": filtered_key,
        "passing_count": len(passing),
        "total_count": len(sra_ids),
        "sra_ids": passing,
    }
