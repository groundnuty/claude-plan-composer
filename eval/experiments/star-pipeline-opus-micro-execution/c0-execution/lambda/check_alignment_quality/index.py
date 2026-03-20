"""
check_alignment_quality – Lambda function
------------------------------------------
Reads STAR's Log.final.out from S3 after Stage 2 completes.
Parses the uniquely mapped reads percentage and classifies the sample
per the spec's alignment failure table:

  ≥ 50 %  → aligned           (include in Stage 3)
  20–50 % → low_quality       (do NOT include in Stage 3)
  1–20 %  → likely_non_human  (flag for manual review)
  < 1 %   → non_human         (exclude from atlas)

Input event:
  {
    "sample_id":     "SRR1234567",
    "tissue":        "brain",
    "logs_bucket":   "atlas-pipeline-logs-<account>-<region>",
    "tracking_table": "atlas-pipeline-tracking"   # informational only; DynamoDB
                                                   # updates are done by Step Functions
  }

Assumption: STAR logs are uploaded by the Stage 2 container to
  s3://<logs_bucket>/star-logs/<tissue>/<sample_id>/Log.final.out

Output:
  {
    "sample_id":      "SRR1234567",
    "tissue":         "brain",
    "quality_status": "aligned",   # | low_quality | likely_non_human | non_human
    "mapping_rate":   78.45        # float percentage
  }
"""

import re
import logging
import boto3
from botocore.exceptions import ClientError

logger = logging.getLogger()
logger.setLevel(logging.INFO)

s3 = boto3.client("s3")

# Regex to extract the uniquely mapped reads percentage from Log.final.out.
_MAPPING_RATE_RE = re.compile(
    r"Uniquely mapped reads %\s*\|\s*([\d.]+)%"
)


def _classify(mapping_rate: float) -> str:
    if mapping_rate >= 50.0:
        return "aligned"
    elif mapping_rate >= 20.0:
        return "low_quality"
    elif mapping_rate >= 1.0:
        return "likely_non_human"
    else:
        return "non_human"


def handler(event, context):
    sample_id = event["sample_id"]
    tissue = event["tissue"]
    logs_bucket = event["logs_bucket"]

    log_key = f"star-logs/{tissue}/{sample_id}/Log.final.out"
    logger.info("Reading STAR log s3://%s/%s", logs_bucket, log_key)

    try:
        resp = s3.get_object(Bucket=logs_bucket, Key=log_key)
        log_content = resp["Body"].read().decode("utf-8")
    except ClientError as exc:
        error_code = exc.response["Error"]["Code"]
        if error_code in ("NoSuchKey", "404"):
            # Log file missing – treat as failed alignment (mapping_rate = 0)
            logger.warning("STAR log not found for %s/%s; treating as non_human.", tissue, sample_id)
            return {
                "sample_id": sample_id,
                "tissue": tissue,
                "quality_status": "non_human",
                "mapping_rate": 0.0,
            }
        raise

    match = _MAPPING_RATE_RE.search(log_content)
    if not match:
        logger.warning(
            "Could not parse mapping rate from log for %s/%s; treating as non_human.",
            tissue, sample_id,
        )
        return {
            "sample_id": sample_id,
            "tissue": tissue,
            "quality_status": "non_human",
            "mapping_rate": 0.0,
        }

    mapping_rate = float(match.group(1))
    quality_status = _classify(mapping_rate)

    logger.info(
        "Sample %s/%s: mapping_rate=%.2f%% → %s",
        tissue, sample_id, mapping_rate, quality_status,
    )

    return {
        "sample_id": sample_id,
        "tissue": tissue,
        "quality_status": quality_status,
        "mapping_rate": mapping_rate,
    }
