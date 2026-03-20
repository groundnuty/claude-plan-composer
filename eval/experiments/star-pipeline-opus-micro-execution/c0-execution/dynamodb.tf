################################################################################
# dynamodb.tf
# Single tracking table: atlas-pipeline-tracking.
#
# Schema
# ──────
#   PK  entity_id   (S)  "SAMPLE#<tissue>#<sample_id>"  |  "TISSUE#<tissue>"
#   SK  record_type (S)  "SAMPLE"                       |  "TISSUE"
#
# GSI  tissue-status-index
#   PK  tissue  (S)  – enables per-tissue queries
#   SK  status  (S)  – enables per-tissue + per-status queries (used by
#                      CloudWatch custom metrics and check_stage3_readiness Lambda)
#
# All status values from the spec:
#   SAMPLE: queued | downloading | downloaded | aligning | aligned |
#           low_quality | likely_non_human | non_human | failed | download_failed
#   TISSUE: processing | normalizing | complete | normalization_failed |
#           flagged_insufficient_samples
################################################################################

resource "aws_dynamodb_table" "tracking" {
  name         = "atlas-pipeline-tracking"
  billing_mode = "PAY_PER_REQUEST" # Assumption: on-demand capacity avoids provisioning guesswork
                                    # for bursty pipeline workloads.
  hash_key  = "entity_id"
  range_key = "record_type"

  attribute {
    name = "entity_id"
    type = "S"
  }

  attribute {
    name = "record_type"
    type = "S"
  }

  attribute {
    name = "tissue"
    type = "S"
  }

  attribute {
    name = "status"
    type = "S"
  }

  global_secondary_index {
    name            = "tissue-status-index"
    hash_key        = "tissue"
    range_key       = "status"
    projection_type = "ALL"
  }

  point_in_time_recovery {
    enabled = true
  }

  tags = {
    Name = "atlas-pipeline-tracking"
  }
}
