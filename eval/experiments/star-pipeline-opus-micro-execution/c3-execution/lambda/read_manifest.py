"""
read_manifest Lambda

Reads a tissue manifest CSV from S3 and returns the list of SRA IDs.

Input event:
  {
    "tissue": "liver",
    "bucket": "star-atlas-output"
  }

Output:
  {
    "tissue": "liver",
    "bucket": "star-atlas-output",
    "manifest_key": "manifests/liver.csv",
    "sra_ids": ["SRR1234567", ...],
    "sample_count": 400
  }

Expected S3 key: s3://<bucket>/manifests/<tissue>.csv
Expected CSV format: header row with at least a "sra_id" column.
"""

import csv
import io
import json
import logging
import boto3

logger = logging.getLogger(__name__)
logger.setLevel(logging.INFO)

s3 = boto3.client("s3")


def handler(event, context):
    tissue = event["tissue"]
    bucket = event["bucket"]
    manifest_key = f"manifests/{tissue}.csv"

    logger.info("Reading manifest s3://%s/%s", bucket, manifest_key)

    response = s3.get_object(Bucket=bucket, Key=manifest_key)
    content = response["Body"].read().decode("utf-8")

    reader = csv.DictReader(io.StringIO(content))
    sra_ids = [row["sra_id"].strip() for row in reader if row.get("sra_id", "").strip()]

    logger.info("Found %d samples for tissue=%s", len(sra_ids), tissue)

    return {
        "tissue": tissue,
        "bucket": bucket,
        "manifest_key": manifest_key,
        "sra_ids": sra_ids,
        "sample_count": len(sra_ids),
    }
