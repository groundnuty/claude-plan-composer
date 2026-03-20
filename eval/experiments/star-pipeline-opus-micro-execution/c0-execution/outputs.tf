################################################################################
# outputs.tf
# Key resource identifiers surfaced after apply.
################################################################################

output "state_machine_arn" {
  description = "ARN of the Atlas pipeline Step Functions state machine."
  value       = aws_sfn_state_machine.atlas_pipeline.arn
}

output "state_machine_name" {
  description = "Name of the Step Functions state machine."
  value       = aws_sfn_state_machine.atlas_pipeline.name
}

output "tracking_table_name" {
  description = "DynamoDB table name for per-sample and per-tissue status tracking."
  value       = aws_dynamodb_table.tracking.name
}

output "tracking_table_arn" {
  description = "DynamoDB table ARN."
  value       = aws_dynamodb_table.tracking.arn
}

output "s3_input_bucket" {
  description = "S3 bucket for sample manifests and STAR index archive."
  value       = aws_s3_bucket.input.bucket
}

output "s3_fastq_bucket" {
  description = "S3 bucket for FASTQ files (Stage 1 output, deleted after Stage 2)."
  value       = aws_s3_bucket.fastq.bucket
}

output "s3_counts_bucket" {
  description = "S3 bucket for STAR gene count files (Stage 2 output, permanent)."
  value       = aws_s3_bucket.counts.bucket
}

output "s3_logs_bucket" {
  description = "S3 bucket for per-sample logs and alignment metrics."
  value       = aws_s3_bucket.logs.bucket
}

output "s3_output_bucket" {
  description = "S3 bucket for final normalised expression matrices (Stage 3 output)."
  value       = aws_s3_bucket.output.bucket
}

output "batch_job_queue_stage12_arn" {
  description = "Batch job queue ARN for Stage 1 and Stage 2 jobs."
  value       = aws_batch_job_queue.stage12.arn
}

output "batch_job_queue_stage3_arn" {
  description = "Batch job queue ARN for Stage 3 normalization jobs."
  value       = aws_batch_job_queue.stage3.arn
}

output "sns_alerts_topic_arn" {
  description = "SNS topic ARN for pipeline failure alerts."
  value       = aws_sns_topic.pipeline_alerts.arn
}

output "cloudwatch_dashboard_url" {
  description = "URL to the CloudWatch pipeline dashboard."
  value       = "https://${data.aws_region.current.name}.console.aws.amazon.com/cloudwatch/home?region=${data.aws_region.current.name}#dashboards:name=atlas-pipeline"
}
