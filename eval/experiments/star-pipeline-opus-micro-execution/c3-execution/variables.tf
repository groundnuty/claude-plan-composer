variable "aws_region" {
  description = "AWS region for all resources"
  type        = string
  default     = "us-east-1"
}

variable "environment" {
  description = "Deployment environment (e.g. prod, staging)"
  type        = string
  default     = "prod"
}

variable "project_name" {
  description = "Project name used as a prefix for resource names"
  type        = string
  default     = "star-atlas"
}

variable "account_id" {
  description = "AWS account ID (used for ECR image URIs and IAM ARNs)"
  type        = string
}

variable "alert_email" {
  description = "Email address that receives SNS alert notifications"
  type        = string
}

variable "s3_bucket_name" {
  description = "Name of the main S3 output bucket (GeneCounts, logs, normalized matrices)"
  type        = string
  default     = "star-atlas-output"
}

variable "min_passing_samples" {
  description = "Minimum number of samples that must pass quality gates before DESeq2 runs. Pipeline aborts with SNS alert if below this threshold."
  type        = number
  default     = 30
}

# ASSUMPTION: 20 tissues are processed in parallel as specified. This list
# can be overridden at apply-time without changing the state machine definition.
variable "tissues" {
  description = "Ordered list of tissue names to process (max 20 run in parallel per spec)"
  type        = list(string)
  default = [
    "liver",
    "lung",
    "heart",
    "kidney",
    "brain",
    "spleen",
    "pancreas",
    "colon",
    "stomach",
    "esophagus",
    "thyroid",
    "ovary",
    "testis",
    "prostate",
    "breast",
    "skin",
    "muscle",
    "adipose",
    "blood",
    "bone_marrow",
  ]
}

variable "daily_spend_threshold" {
  description = "Daily spend threshold in USD that triggers a billing alarm"
  type        = number
  default     = 500
}

variable "vpc_cidr" {
  description = "CIDR block for the VPC created for Batch compute instances"
  type        = string
  default     = "10.0.0.0/16"
}
