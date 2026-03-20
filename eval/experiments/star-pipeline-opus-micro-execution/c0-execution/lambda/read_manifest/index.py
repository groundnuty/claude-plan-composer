"""
read_manifest – Lambda function
--------------------------------
Reads a tissue sample manifest from S3 and returns a structured list of
sample objects for use by the Step Functions inner Map state.

Input event:
  {
    "tissue":       "brain",
    "input_bucket": "atlas-pipeline-input-<account>-<region>"
  }

Assumption: manifest files are stored at
  s3://<input_bucket>/manifests/<tissue>.json
with the following JSON structure:
  {
    "tissue":  "brain",
    "samples": ["SRR1234567", "SRR1234568", ...]
  }

Output:
  {
    "tissue":       "brain",
    "samples":      [{"sample_id": "SRR1234567", "tissue": "brain"}, ...],
    "sample_count": 400
  }
"""

import json
import boto3
import logging

logger = logging.getLogger()
logger.setLevel(logging.INFO)

s3 = boto3.client("s3")


def handler(event, context):
    tissue = event["tissue"]
    input_bucket = event["input_bucket"]
    key = f"manifests/{tissue}.json"

    logger.info("Reading manifest s3://%s/%s", input_bucket, key)

    try:
        resp = s3.get_object(Bucket=input_bucket, Key=key)
        manifest = json.loads(resp["Body"].read())
    except s3.exceptions.NoSuchKey:
        raise ValueError(f"Manifest not found: s3://{input_bucket}/{key}")

    raw_samples = manifest.get("samples", [])
    if not raw_samples:
        raise ValueError(f"Manifest for tissue '{tissue}' contains no samples.")

    # Enrich each SRA accession into a dict that the inner Map iterator can
    # pass directly as job context (sample_id + tissue both available as $.xxx).
    samples = [{"sample_id": sid, "tissue": tissue} for sid in raw_samples]

    logger.info("Tissue %s: %d samples loaded from manifest.", tissue, len(samples))

    return {
        "tissue": tissue,
        "samples": samples,
        "sample_count": len(samples),
    }
