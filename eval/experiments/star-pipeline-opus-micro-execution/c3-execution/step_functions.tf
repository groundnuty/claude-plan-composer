# CloudWatch log groups for Step Functions execution logging
resource "aws_cloudwatch_log_group" "sfn_per_tissue" {
  name              = "/aws/states/${local.name_prefix}/per-tissue"
  retention_in_days = 30
}

resource "aws_cloudwatch_log_group" "sfn_parent" {
  name              = "/aws/states/${local.name_prefix}/parent"
  retention_in_days = 30
}

# ===========================================================================
# Per-tissue state machine
# ===========================================================================
# Flow: ReadManifest → Map(SubmitBatchJobs[MaxConcurrency=150]) →
#       QualityFilter → CheckSampleCount → DESeq2 → SNS Done
#
# The circuit breaker pattern is embedded in the Map iterator:
#   CheckCircuitBreaker → IsCircuitOpen → [Wait 30min | SubmitBatchJob]

resource "aws_sfn_state_machine" "per_tissue" {
  name     = "${local.name_prefix}-per-tissue"
  role_arn = aws_iam_role.sfn_exec.arn

  definition = templatefile("${path.module}/templates/per_tissue_sfn.json.tftpl", {
    read_manifest_arn             = aws_lambda_function.read_manifest.arn
    quality_filter_arn            = aws_lambda_function.quality_filter.arn
    check_circuit_breaker_arn     = aws_lambda_function.check_circuit_breaker.arn
    download_align_job_def_arn    = aws_batch_job_definition.download_align.arn
    download_align_oom_job_def_arn = aws_batch_job_definition.download_align_oom.arn
    main_job_queue_arn            = aws_batch_job_queue.main.arn
    oom_job_queue_arn             = aws_batch_job_queue.oom_fallback.arn
    deseq2_job_def_arn            = aws_batch_job_definition.deseq2_normalize.arn
    deseq2_job_queue_arn          = aws_batch_job_queue.deseq2.arn
    alerts_topic_arn              = aws_sns_topic.alerts.arn
    min_passing_samples           = var.min_passing_samples
  })

  logging_configuration {
    log_destination        = "${aws_cloudwatch_log_group.sfn_per_tissue.arn}:*"
    include_execution_data = true
    level                  = "ERROR"
  }

  tracing_configuration {
    enabled = true
  }

  tags = {
    Name = "${local.name_prefix}-per-tissue"
  }
}

# ===========================================================================
# Parent state machine
# ===========================================================================
# Launches 20 parallel tissue executions (MaxConcurrency=20).
# Each child execution is started with .sync:2 (waits for completion).
# Individual tissue failures do not abort other tissues.
#
# Invocation: StartExecution with input:
#   {
#     "tissues": ["liver", "lung", ...],
#     "bucket":  "star-atlas-output"
#   }
# ASSUMPTION: tissues list defaults to var.tissues but can be overridden at
# execution time to run a subset of tissues for testing or re-processing.

resource "aws_sfn_state_machine" "parent" {
  name     = "${local.name_prefix}-parent"
  role_arn = aws_iam_role.sfn_exec.arn

  definition = templatefile("${path.module}/templates/parent_sfn.json.tftpl", {
    per_tissue_state_machine_arn = aws_sfn_state_machine.per_tissue.arn
    alerts_topic_arn             = aws_sns_topic.alerts.arn
  })

  logging_configuration {
    log_destination        = "${aws_cloudwatch_log_group.sfn_parent.arn}:*"
    include_execution_data = false # Parent executions contain large tissue result arrays
    level                  = "ERROR"
  }

  tracing_configuration {
    enabled = true
  }

  tags = {
    Name = "${local.name_prefix}-parent"
  }
}
