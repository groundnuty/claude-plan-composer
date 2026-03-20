"""
check_stage3_readiness – Lambda function
-----------------------------------------
Queries the DynamoDB tracking table to count the number of successfully
aligned samples for a given tissue.  Returns whether the tissue has enough
good samples to proceed with Stage 3 DESeq2 normalization.

Per spec: "If fewer than 30 good samples, flag tissue for manual review;
do not normalize."

Input event:
  {
    "tissue":          "brain",
    "tracking_table":  "atlas-pipeline-tracking",
    "min_good_samples": 30
  }

Output:
  {
    "tissue":            "brain",
    "good_sample_count": 245,
    "ready":             true,
    "message":           "Found 245 good samples for tissue brain. Proceeding with Stage 3."
  }
"""

import boto3
import logging
from boto3.dynamodb.conditions import Key

logger = logging.getLogger()
logger.setLevel(logging.INFO)

dynamodb = boto3.resource("dynamodb")


def handler(event, context):
    tissue = event["tissue"]
    tracking_table = event["tracking_table"]
    min_good_samples = int(event.get("min_good_samples", 30))

    table = dynamodb.Table(tracking_table)

    # Query the tissue-status-index GSI for samples with status = "aligned".
    # Assumption: the GSI has PK=tissue (S), SK=status (S) – matches dynamodb.tf.
    response = table.query(
        IndexName="tissue-status-index",
        KeyConditionExpression=Key("tissue").eq(tissue) & Key("status").eq("aligned"),
    )

    good_count = response.get("Count", 0)

    # Handle paginated results (unlikely for ≤400 samples but defensive).
    while "LastEvaluatedKey" in response:
        response = table.query(
            IndexName="tissue-status-index",
            KeyConditionExpression=Key("tissue").eq(tissue) & Key("status").eq("aligned"),
            ExclusiveStartKey=response["LastEvaluatedKey"],
        )
        good_count += response.get("Count", 0)

    ready = good_count >= min_good_samples

    if ready:
        message = (
            f"Found {good_count} good samples for tissue {tissue}. "
            "Proceeding with Stage 3 normalization."
        )
    else:
        message = (
            f"Only {good_count} aligned samples for tissue {tissue} "
            f"(minimum required: {min_good_samples}). "
            "Flagging for manual review; Stage 3 will not run."
        )

    logger.info(message)

    return {
        "tissue": tissue,
        "good_sample_count": good_count,
        "ready": ready,
        "message": message,
    }
