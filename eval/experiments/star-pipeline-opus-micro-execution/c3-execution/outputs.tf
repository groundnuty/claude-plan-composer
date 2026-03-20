output "s3_output_bucket" {
  description = "Name of the main S3 output bucket"
  value       = aws_s3_bucket.output.bucket
}

output "s3_index_bucket" {
  description = "Name of the STAR genome index S3 bucket"
  value       = aws_s3_bucket.index.bucket
}

output "dynamodb_tracking_table" {
  description = "Name of the DynamoDB job tracking table"
  value       = aws_dynamodb_table.tracking.name
}

output "ecr_repository_url" {
  description = "ECR repository URL for the star-atlas container image"
  value       = aws_ecr_repository.star_atlas.repository_url
}

output "batch_main_job_queue_arn" {
  description = "ARN of the main Batch job queue (download + align)"
  value       = aws_batch_job_queue.main.arn
}

output "batch_oom_fallback_job_queue_arn" {
  description = "ARN of the OOM fallback Batch job queue (r6i.4xlarge)"
  value       = aws_batch_job_queue.oom_fallback.arn
}

output "batch_deseq2_job_queue_arn" {
  description = "ARN of the DESeq2 normalization Batch job queue"
  value       = aws_batch_job_queue.deseq2.arn
}

output "batch_download_align_job_definition_arn" {
  description = "ARN of the download+align Batch job definition"
  value       = aws_batch_job_definition.download_align.arn
}

output "batch_deseq2_job_definition_arn" {
  description = "ARN of the DESeq2 normalization Batch job definition"
  value       = aws_batch_job_definition.deseq2_normalize.arn
}

output "per_tissue_state_machine_arn" {
  description = "ARN of the per-tissue Step Functions state machine"
  value       = aws_sfn_state_machine.per_tissue.arn
}

output "parent_state_machine_arn" {
  description = "ARN of the parent Step Functions state machine (launches 20 parallel tissues)"
  value       = aws_sfn_state_machine.parent.arn
}

output "sns_alerts_topic_arn" {
  description = "ARN of the SNS alerts topic"
  value       = aws_sns_topic.alerts.arn
}

output "cloudwatch_dashboard_url" {
  description = "URL to the CloudWatch pipeline dashboard"
  value       = "https://${var.aws_region}.console.aws.amazon.com/cloudwatch/home?region=${var.aws_region}#dashboards:name=${aws_cloudwatch_dashboard.main.dashboard_name}"
}

output "launch_parent_execution_cli" {
  description = "AWS CLI command to start the parent pipeline execution"
  value       = <<-EOT
    aws stepfunctions start-execution \
      --state-machine-arn ${aws_sfn_state_machine.parent.arn} \
      --input '{"tissues": ${jsonencode(var.tissues)}, "bucket": "${aws_s3_bucket.output.bucket}"}'
  EOT
}
