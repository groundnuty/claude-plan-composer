################################################################################
# variables.tf
# Input variables for the Atlas RNA-seq pipeline infrastructure.
################################################################################

variable "aws_region" {
  description = "AWS region in which to deploy all resources."
  type        = string
  default     = "us-east-1"
}

variable "project_name" {
  description = "Short identifier prepended to resource names and applied as a tag."
  type        = string
  default     = "atlas-pipeline"
}

variable "alert_email" {
  description = "Email address that receives CloudWatch alarm notifications via SNS."
  type        = string
}

# ──────────────────────────────────────────────────────────────────────────────
# Container images  (must be ECR URIs built externally)
# ──────────────────────────────────────────────────────────────────────────────

variable "stage1_container_image" {
  description = "ECR image URI for Stage 1 – SRA Toolkit 3.0+ (download + fasterq-dump)."
  type        = string
  # Example: "123456789012.dkr.ecr.us-east-1.amazonaws.com/atlas-stage1:latest"
}

variable "stage2_container_image" {
  description = "ECR image URI for Stage 2 – STAR 2.7.11+ aligner."
  type        = string
}

variable "stage3_container_image" {
  description = "ECR image URI for Stage 3 – R 4.3+ with DESeq2 normalization."
  type        = string
}

# ──────────────────────────────────────────────────────────────────────────────
# Networking  (VPC/subnets created externally; not specified by the pipeline spec)
# ──────────────────────────────────────────────────────────────────────────────

variable "vpc_id" {
  description = "ID of the VPC in which Batch compute environments and Lambda will run."
  type        = string
}

variable "private_subnet_ids" {
  description = "List of private subnet IDs for Batch compute environments (should span ≥2 AZs for Spot availability)."
  type        = list(string)
}

# ──────────────────────────────────────────────────────────────────────────────
# Concurrency tuning  (defaults match specification)
# ──────────────────────────────────────────────────────────────────────────────

variable "max_concurrent_tissues" {
  description = "Maximum number of tissues processed in parallel by the outer Step Functions Map state."
  type        = number
  default     = 5
}

variable "max_concurrent_samples_per_tissue" {
  description = "Maximum number of samples processed concurrently within one tissue (inner Map MaxConcurrency)."
  type        = number
  default     = 40
}

variable "stage3_min_good_samples" {
  description = "Minimum number of 'aligned' samples required before Stage 3 DESeq2 normalization is attempted per tissue."
  type        = number
  default     = 30
}

# ──────────────────────────────────────────────────────────────────────────────
# Alarm thresholds  (defaults match specification)
# ──────────────────────────────────────────────────────────────────────────────

variable "failure_rate_alarm_threshold_pct" {
  description = "Per-tissue failure rate (%) above which a CloudWatch alarm fires."
  type        = number
  default     = 20
}

variable "total_failures_alarm_threshold" {
  description = "Absolute total sample failure count above which a CloudWatch alarm fires."
  type        = number
  default     = 500
}
