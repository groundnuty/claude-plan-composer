################################################################################
# step_functions.tf
# The single Step Functions state machine that orchestrates the entire pipeline.
#
# Input format expected by the state machine:
#   {
#     "tissues": ["brain", "heart", "kidney", ...]   # up to 20 tissue names
#   }
#
# The tissue name is used to construct the S3 manifest path:
#   s3://<input_bucket>/manifests/<tissue>.json
################################################################################

resource "aws_cloudwatch_log_group" "state_machine" {
  name              = "/aws/states/atlas-pipeline"
  retention_in_days = 90
}

resource "aws_sfn_state_machine" "atlas_pipeline" {
  name     = "atlas-pipeline"
  role_arn = aws_iam_role.step_functions_role.arn

  definition = templatefile("${path.module}/templates/state_machine.json.tftpl", {
    # Lambda ARNs
    read_manifest_lambda_arn           = aws_lambda_function.read_manifest.arn
    check_stage3_readiness_lambda_arn  = aws_lambda_function.check_stage3_readiness.arn
    check_alignment_quality_lambda_arn = aws_lambda_function.check_alignment_quality.arn

    # Batch ARNs
    stage1_job_definition_arn = aws_batch_job_definition.stage1.arn
    stage2_job_definition_arn = aws_batch_job_definition.stage2.arn
    stage3_job_definition_arn = aws_batch_job_definition.stage3.arn
    stage12_job_queue_arn     = aws_batch_job_queue.stage12.arn
    stage3_job_queue_arn      = aws_batch_job_queue.stage3.arn

    # DynamoDB
    tracking_table_name = aws_dynamodb_table.tracking.name

    # S3 bucket names (injected as env vars into Batch jobs via ContainerOverrides)
    input_bucket_name  = aws_s3_bucket.input.bucket
    fastq_bucket_name  = aws_s3_bucket.fastq.bucket
    counts_bucket_name = aws_s3_bucket.counts.bucket
    logs_bucket_name   = aws_s3_bucket.logs.bucket
    output_bucket_name = aws_s3_bucket.output.bucket

    # Concurrency and threshold parameters
    max_concurrent_tissues  = var.max_concurrent_tissues
    max_concurrent_samples  = var.max_concurrent_samples_per_tissue
    stage3_min_good_samples = var.stage3_min_good_samples
  })

  logging_configuration {
    log_destination        = "${aws_cloudwatch_log_group.state_machine.arn}:*"
    include_execution_data = true
    level                  = "ERROR"
  }

  tracing_configuration {
    enabled = true
  }

  tags = {
    Name = "atlas-pipeline"
  }
}
