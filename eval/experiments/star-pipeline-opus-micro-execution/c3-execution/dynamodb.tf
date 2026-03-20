# DynamoDB tracking table for per-sample job state and quality metrics.
#
# Primary key: sra_id (String)
# Attributes stored by worker containers:
#   tissue         (String) — e.g. "liver"
#   job_status     (String) — PENDING|DOWNLOADING|ALIGNING|COMPLETE|FAILED|EXCLUDED
#   mapping_rate   (Number) — uniquely mapped reads % from STAR Log.final.out
#   total_reads    (Number) — total input reads
#   error_message  (String) — set on FAILED or EXCLUDED
#   started_at     (String) — ISO-8601 timestamp
#   completed_at   (String) — ISO-8601 timestamp
#
# GSI: tissue-status-index — supports queries like
#   "list all COMPLETE samples for tissue=liver"
#   used by quality filter Lambda and CloudWatch progress widget.
#
# Race condition prevention: workers use conditional writes:
#   ConditionExpression: attribute_not_exists(job_status) OR job_status <> :complete
# This prevents a Batch retry from overwriting a previously COMPLETE record.

resource "aws_dynamodb_table" "tracking" {
  name         = "atlas-tracking"
  billing_mode = "PAY_PER_REQUEST" # Auto-scales with burst load during array jobs
  hash_key     = "sra_id"

  attribute {
    name = "sra_id"
    type = "S"
  }

  # GSI requires both partition key and sort key to be declared as attributes
  attribute {
    name = "tissue"
    type = "S"
  }

  attribute {
    name = "job_status"
    type = "S"
  }

  global_secondary_index {
    name            = "tissue-status-index"
    hash_key        = "tissue"
    range_key       = "job_status"
    projection_type = "ALL" # Project all attributes for dashboard queries
  }

  point_in_time_recovery {
    enabled = true # Per spec: enable PITR for DynamoDB
  }

  tags = {
    Name    = "atlas-tracking"
    Purpose = "pipeline-job-tracking"
  }
}
