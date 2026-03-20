################################################################################
# batch.tf
# AWS Batch resources:
#   • Launch templates (one per stage) – configure EBS gp3 scratch storage
#   • Security group for Batch instances
#   • Compute environments (one per stage) – Spot, instance-family sets per spec
#   • Job queues (Stage 1+2 share a queue; Stage 3 has its own)
#   • Job definitions (one per stage) with resource requirements and retry logic
#
# vCPU/RAM sizing per spec:
#   Stage 1: c5.2xlarge (8 vCPU, 16 GB) – job requests 6 vCPU / 12 GB
#   Stage 2: r5.4xlarge (16 vCPU, 128 GB) – job requests 12 vCPU / 120 GB
#   Stage 3: r5.xlarge (4 vCPU, 32 GB)  – job requests 4 vCPU / 24 GB
#
# Max vCPUs:
#   Stage 2 compute env: 3,200 (200 concurrent × 16 vCPU per spec)
#   Stage 1 compute env: 1,600 (200 concurrent × 8 vCPU)
#   Stage 3 compute env:    80  (5 concurrent tissues × 4 vCPU × 4 = conservative)
################################################################################

# ──────────────────────────────────────────────────────────────────────────────
# Security group  (outbound only – Batch instances need internet for SRA/ECR)
# Assumption: inbound traffic to instances is not required; all comms are
# outbound (SRA download, ECR pull, S3, DynamoDB, CloudWatch).
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_security_group" "batch_instances" {
  name        = "atlas-pipeline-batch-instances"
  description = "Egress-only SG for Atlas pipeline Batch compute instances."
  vpc_id      = var.vpc_id

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
    description = "Allow all outbound traffic (SRA download, ECR, S3, API calls)."
  }

  tags = { Name = "atlas-pipeline-batch-instances" }
}

# ──────────────────────────────────────────────────────────────────────────────
# Launch templates – configure EBS root volume size per stage
# The ECS-optimised AMI maps /dev/xvda as root; increasing it provides the
# scratch space used by job containers at /tmp or a bind-mounted path.
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_launch_template" "stage1" {
  name_prefix = "atlas-stage1-lt-"
  description = "Stage 1 (Download+Convert): 200 GB gp3 scratch per spec."

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = 200
      volume_type           = "gp3"
      delete_on_termination = true
      encrypted             = true
    }
  }

  metadata_options {
    http_tokens                 = "required" # IMDSv2 only
    http_put_response_hop_limit = 2          # ECS containers need hop-limit ≥ 2
  }

  tag_specifications {
    resource_type = "instance"
    tags          = { Name = "atlas-pipeline-stage1" }
  }
}

resource "aws_launch_template" "stage2" {
  name_prefix = "atlas-stage2-lt-"
  description = "Stage 2 (STAR Alignment): 300 GB gp3 scratch per spec."

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = 300
      volume_type           = "gp3"
      delete_on_termination = true
      encrypted             = true
    }
  }

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
  }

  tag_specifications {
    resource_type = "instance"
    tags          = { Name = "atlas-pipeline-stage2" }
  }
}

resource "aws_launch_template" "stage3" {
  name_prefix = "atlas-stage3-lt-"
  description = "Stage 3 (DESeq2 Normalization): 50 GB gp3 scratch per spec."

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = 50
      volume_type           = "gp3"
      delete_on_termination = true
      encrypted             = true
    }
  }

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
  }

  tag_specifications {
    resource_type = "instance"
    tags          = { Name = "atlas-pipeline-stage3" }
  }
}

# ──────────────────────────────────────────────────────────────────────────────
# Compute environments
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_batch_compute_environment" "stage1" {
  compute_environment_name = "atlas-pipeline-stage1"
  type                     = "MANAGED"
  service_role             = aws_iam_role.batch_service_role.arn
  state                    = "ENABLED"

  compute_resources {
    type                = "SPOT"
    allocation_strategy = "SPOT_CAPACITY_OPTIMIZED"

    # Spec: c5.2xlarge for Stage 1; allow c5a as a fallback for Spot availability.
    instance_type = ["c5.2xlarge", "c5a.2xlarge"]

    min_vcpus = 0
    max_vcpus = 1600 # 200 concurrent jobs × 8 vCPUs

    spot_iam_fleet_role = aws_iam_role.spot_fleet_role.arn
    instance_role       = aws_iam_instance_profile.batch_instance_profile.arn

    security_group_ids = [aws_security_group.batch_instances.id]
    subnets            = var.private_subnet_ids

    launch_template {
      launch_template_id = aws_launch_template.stage1.id
    }

    tags = { Stage = "stage1" }
  }

  depends_on = [aws_iam_role_policy_attachment.batch_service]
}

resource "aws_batch_compute_environment" "stage2" {
  compute_environment_name = "atlas-pipeline-stage2"
  type                     = "MANAGED"
  service_role             = aws_iam_role.batch_service_role.arn
  state                    = "ENABLED"

  compute_resources {
    type                = "SPOT"
    allocation_strategy = "SPOT_CAPACITY_OPTIMIZED"

    # Spec explicitly lists r5, r5a, r5n, r6i families for better Spot availability.
    instance_type = ["r5.4xlarge", "r5a.4xlarge", "r5n.4xlarge", "r6i.4xlarge"]

    min_vcpus = 0
    max_vcpus = 3200 # 200 concurrent jobs × 16 vCPUs per spec

    spot_iam_fleet_role = aws_iam_role.spot_fleet_role.arn
    instance_role       = aws_iam_instance_profile.batch_instance_profile.arn

    security_group_ids = [aws_security_group.batch_instances.id]
    subnets            = var.private_subnet_ids

    launch_template {
      launch_template_id = aws_launch_template.stage2.id
    }

    tags = { Stage = "stage2" }
  }

  depends_on = [aws_iam_role_policy_attachment.batch_service]
}

resource "aws_batch_compute_environment" "stage3" {
  compute_environment_name = "atlas-pipeline-stage3"
  type                     = "MANAGED"
  service_role             = aws_iam_role.batch_service_role.arn
  state                    = "ENABLED"

  compute_resources {
    type                = "SPOT"
    allocation_strategy = "SPOT_CAPACITY_OPTIMIZED"

    instance_type = ["r5.xlarge", "r5a.xlarge"]

    min_vcpus = 0
    max_vcpus = 80 # 5 concurrent tissues × 4 vCPUs × 4 (safety margin)

    spot_iam_fleet_role = aws_iam_role.spot_fleet_role.arn
    instance_role       = aws_iam_instance_profile.batch_instance_profile.arn

    security_group_ids = [aws_security_group.batch_instances.id]
    subnets            = var.private_subnet_ids

    launch_template {
      launch_template_id = aws_launch_template.stage3.id
    }

    tags = { Stage = "stage3" }
  }

  depends_on = [aws_iam_role_policy_attachment.batch_service]
}

# ──────────────────────────────────────────────────────────────────────────────
# Job queues
# Stage 1 and Stage 2 share one queue (sequential per-sample chaining is
# enforced by Step Functions, not by separate queues).
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_batch_job_queue" "stage12" {
  name     = "atlas-pipeline-stage12-queue"
  state    = "ENABLED"
  priority = 10

  compute_environment_order {
    order               = 1
    compute_environment = aws_batch_compute_environment.stage1.arn
  }

  compute_environment_order {
    order               = 2
    compute_environment = aws_batch_compute_environment.stage2.arn
  }
}

resource "aws_batch_job_queue" "stage3" {
  name     = "atlas-pipeline-stage3-queue"
  state    = "ENABLED"
  priority = 10

  compute_environment_order {
    order               = 1
    compute_environment = aws_batch_compute_environment.stage3.arn
  }
}

# ──────────────────────────────────────────────────────────────────────────────
# Job definitions
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_batch_job_definition" "stage1" {
  name = "atlas-pipeline-stage1"
  type = "container"

  # Retry strategy per spec: maxRetries 3.
  # evaluateOnExit rules implement spec error-handling table for Stage 1:
  #   exit 2  = SRA file not found/withdrawn → do NOT retry (mark as download_failed)
  #   Spot interruption (status reason contains "Host EC2*terminated") → RETRY
  #   all other failures → RETRY up to attempts limit
  retry_strategy {
    attempts = 3

    evaluate_on_exit {
      # Assumption: Stage 1 container script exits with code 2 for
      # "SRA file not found / withdrawn" so Batch skips retries for that case.
      on_exit_code = "2"
      action       = "EXIT"
    }

    evaluate_on_exit {
      on_status_reason = "Host EC2*terminated"
      action           = "RETRY"
    }

    evaluate_on_exit {
      on_reason = "CannotPullContainerError*"
      action    = "RETRY"
    }
  }

  timeout {
    # 60 min hard ceiling (spec: 15–60 min/sample) + buffer
    attempt_duration_seconds = 4500
  }

  container_properties = jsonencode({
    image      = var.stage1_container_image
    jobRoleArn = aws_iam_role.batch_job_role.arn

    resourceRequirements = [
      { type = "VCPU",   value = "6"     },
      { type = "MEMORY", value = "12288" }, # 12 GB per spec
    ]

    # Environment variables provide S3 bucket names and the tracking table name.
    # SAMPLE_ID and TISSUE are injected per-job via ContainerOverrides in SF.
    environment = [
      { name = "TRACKING_TABLE", value = aws_dynamodb_table.tracking.name },
      { name = "INPUT_BUCKET",   value = aws_s3_bucket.input.bucket        },
      { name = "FASTQ_BUCKET",   value = aws_s3_bucket.fastq.bucket        },
      { name = "LOGS_BUCKET",    value = aws_s3_bucket.logs.bucket         },
    ]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = "/atlas-pipeline/stage1"
        "awslogs-region"        = data.aws_region.current.name
        "awslogs-stream-prefix" = "batch"
      }
    }
  })
}

resource "aws_batch_job_definition" "stage2" {
  name = "atlas-pipeline-stage2"
  type = "container"

  retry_strategy {
    attempts = 3

    evaluate_on_exit {
      # OOM on Stage 2 → do NOT auto-retry on the same instance type; let Step
      # Functions Catch handle it (spec says "log and mark failed" for OOM).
      # Assumption: container script exits 137 on OOM kill.
      on_exit_code = "137"
      action       = "EXIT"
    }

    evaluate_on_exit {
      on_status_reason = "Host EC2*terminated"
      action           = "RETRY"
    }

    evaluate_on_exit {
      on_reason = "CannotPullContainerError*"
      action    = "RETRY"
    }
  }

  timeout {
    attempt_duration_seconds = 3600 # 60 min (spec: 15–45 min/sample)
  }

  container_properties = jsonencode({
    image      = var.stage2_container_image
    jobRoleArn = aws_iam_role.batch_job_role.arn

    resourceRequirements = [
      { type = "VCPU",   value = "12"     },
      { type = "MEMORY", value = "122880" }, # 120 GB per spec
    ]

    environment = [
      { name = "TRACKING_TABLE", value = aws_dynamodb_table.tracking.name },
      { name = "INPUT_BUCKET",   value = aws_s3_bucket.input.bucket        },
      { name = "FASTQ_BUCKET",   value = aws_s3_bucket.fastq.bucket        },
      { name = "COUNTS_BUCKET",  value = aws_s3_bucket.counts.bucket       },
      { name = "LOGS_BUCKET",    value = aws_s3_bucket.logs.bucket         },
    ]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = "/atlas-pipeline/stage2"
        "awslogs-region"        = data.aws_region.current.name
        "awslogs-stream-prefix" = "batch"
      }
    }
  })
}

resource "aws_batch_job_definition" "stage3" {
  name = "atlas-pipeline-stage3"
  type = "container"

  retry_strategy {
    attempts = 3

    evaluate_on_exit {
      on_status_reason = "Host EC2*terminated"
      action           = "RETRY"
    }
  }

  timeout {
    attempt_duration_seconds = 3600 # 60 min (spec: 10–30 min/tissue)
  }

  container_properties = jsonencode({
    image      = var.stage3_container_image
    jobRoleArn = aws_iam_role.batch_job_role.arn

    resourceRequirements = [
      { type = "VCPU",   value = "4"     },
      { type = "MEMORY", value = "24576" }, # 24 GB per spec
    ]

    environment = [
      { name = "TRACKING_TABLE", value = aws_dynamodb_table.tracking.name },
      { name = "COUNTS_BUCKET",  value = aws_s3_bucket.counts.bucket       },
      { name = "OUTPUT_BUCKET",  value = aws_s3_bucket.output.bucket       },
      { name = "LOGS_BUCKET",    value = aws_s3_bucket.logs.bucket         },
    ]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = "/atlas-pipeline/stage3"
        "awslogs-region"        = data.aws_region.current.name
        "awslogs-stream-prefix" = "batch"
      }
    }
  })
}

# ──────────────────────────────────────────────────────────────────────────────
# CloudWatch Log groups for Batch job logs
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_cloudwatch_log_group" "batch_stage1" {
  name              = "/atlas-pipeline/stage1"
  retention_in_days = 90
}

resource "aws_cloudwatch_log_group" "batch_stage2" {
  name              = "/atlas-pipeline/stage2"
  retention_in_days = 90
}

resource "aws_cloudwatch_log_group" "batch_stage3" {
  name              = "/atlas-pipeline/stage3"
  retention_in_days = 90
}
