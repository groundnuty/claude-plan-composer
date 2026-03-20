# ===========================================================================
# CloudWatch Log Groups (referenced by job definitions below)
# ===========================================================================

resource "aws_cloudwatch_log_group" "batch_download_align" {
  name              = "/aws/batch/${local.name_prefix}/download-align"
  retention_in_days = 30
}

resource "aws_cloudwatch_log_group" "batch_deseq2" {
  name              = "/aws/batch/${local.name_prefix}/deseq2"
  retention_in_days = 30
}

# ===========================================================================
# Compute Environments
# ===========================================================================

# ---- Main: download + align (r6i/r6id/r7i/r5 Spot) ----
# maxvCpus 1600 supports ~200 concurrent r6i.2xlarge (8 vCPU each).
# At 200 concurrent × ~25 min average → 7,250 samples in ~15 hours per spec.
resource "aws_batch_compute_environment" "spot_main" {
  compute_environment_name = "star-atlas-spot-ce"
  type                     = "MANAGED"
  service_role             = aws_iam_role.batch_service.arn

  compute_resources {
    type                = "SPOT"
    allocation_strategy = "SPOT_CAPACITY_OPTIMIZED"
    min_vcpus           = 0
    max_vcpus           = 1600

    instance_type = local.main_instance_types
    instance_role = aws_iam_instance_profile.ecs_instance.arn

    subnets            = aws_subnet.public[*].id
    security_group_ids = [aws_security_group.batch.id]

    launch_template {
      launch_template_id = aws_launch_template.batch_workers.id
      version            = "$Latest"
    }

    ec2_configuration {
      image_type = "ECS_AL2023"
    }

    tags = {
      Name    = "${local.name_prefix}-batch-spot-main"
      Project = var.project_name
    }
  }

  depends_on = [aws_iam_role_policy_attachment.batch_service]
}

# ---- OOM fallback: r6i.4xlarge Spot (16 vCPU, 128 GiB) ----
# Handles samples that OOM on 64 GiB (rare). maxvCpus=128 → max 8 concurrent.
resource "aws_batch_compute_environment" "spot_oom" {
  compute_environment_name = "star-atlas-spot-oom-ce"
  type                     = "MANAGED"
  service_role             = aws_iam_role.batch_service.arn

  compute_resources {
    type                = "SPOT"
    allocation_strategy = "SPOT_CAPACITY_OPTIMIZED"
    min_vcpus           = 0
    max_vcpus           = 128

    instance_type = local.oom_instance_types
    instance_role = aws_iam_instance_profile.ecs_instance.arn

    subnets            = aws_subnet.public[*].id
    security_group_ids = [aws_security_group.batch.id]

    launch_template {
      launch_template_id = aws_launch_template.batch_workers.id
      version            = "$Latest"
    }

    ec2_configuration {
      image_type = "ECS_AL2023"
    }

    tags = {
      Name    = "${local.name_prefix}-batch-spot-oom"
      Project = var.project_name
    }
  }

  depends_on = [aws_iam_role_policy_attachment.batch_service]
}

# ---- DESeq2 normalization: m6i.large Spot (2 vCPU, 8 GiB) ----
# Small count matrices; one job per tissue. maxvCpus=40 → 20 concurrent tissues.
resource "aws_batch_compute_environment" "spot_deseq2" {
  compute_environment_name = "star-atlas-spot-deseq2-ce"
  type                     = "MANAGED"
  service_role             = aws_iam_role.batch_service.arn

  compute_resources {
    type                = "SPOT"
    allocation_strategy = "SPOT_CAPACITY_OPTIMIZED"
    min_vcpus           = 0
    max_vcpus           = 40

    instance_type = local.deseq2_instance_types
    instance_role = aws_iam_instance_profile.ecs_instance.arn

    subnets            = aws_subnet.public[*].id
    security_group_ids = [aws_security_group.batch.id]

    ec2_configuration {
      image_type = "ECS_AL2023"
    }

    tags = {
      Name    = "${local.name_prefix}-batch-spot-deseq2"
      Project = var.project_name
    }
  }

  depends_on = [aws_iam_role_policy_attachment.batch_service]
}

# ===========================================================================
# Job Queues
# ===========================================================================

resource "aws_batch_job_queue" "main" {
  name     = "star-atlas-main-queue"
  state    = "ENABLED"
  priority = 10

  compute_environment_order {
    order               = 1
    compute_environment = aws_batch_compute_environment.spot_main.arn
  }
}

resource "aws_batch_job_queue" "oom_fallback" {
  name     = "star-atlas-oom-fallback-queue"
  state    = "ENABLED"
  priority = 10

  compute_environment_order {
    order               = 1
    compute_environment = aws_batch_compute_environment.spot_oom.arn
  }
}

resource "aws_batch_job_queue" "deseq2" {
  name     = "star-atlas-deseq2-queue"
  state    = "ENABLED"
  priority = 10

  compute_environment_order {
    order               = 1
    compute_environment = aws_batch_compute_environment.spot_deseq2.arn
  }
}

# ===========================================================================
# Job Definitions
# ===========================================================================

# ---- download + align (main queue, 8 vCPU / 56 GiB) ----
# Container script: /scripts/process_sample.sh <sra_id> <tissue> <s3_bucket>
# Parameters sra_id/tissue/s3_bucket are injected by Step Functions via Ref::
#
# Retry logic (per spec):
#   Host EC2* → Spot interruption → RETRY (new instance)
#   137        → OOM kill → RETRY once (may be transient); repeated OOM
#               routed to oom-fallback-queue by Step Functions catch logic
#   0          → success → EXIT
#   *          → application error (data issue, not transient) → EXIT

resource "aws_batch_job_definition" "download_align" {
  name = "star-download-align"
  type = "container"

  container_properties = jsonencode({
    image = "${var.account_id}.dkr.ecr.${var.aws_region}.amazonaws.com/star-atlas:v1.0"

    resourceRequirements = [
      { type = "VCPU",   value = "8" },
      { type = "MEMORY", value = "56000" },
    ]

    # Ref:: substitution is resolved by Batch using job Parameters at submit time
    command = [
      "/scripts/process_sample.sh",
      "Ref::sra_id",
      "Ref::tissue",
      "Ref::s3_bucket",
    ]

    environment = [
      { name = "AWS_DEFAULT_REGION", value = var.aws_region },
      { name = "DYNAMODB_TABLE",     value = aws_dynamodb_table.tracking.name },
      { name = "S3_INDEX_BUCKET",    value = aws_s3_bucket.index.bucket },
      # OOM fallback queue ARN so the script can emit a custom metric to trigger re-routing
      { name = "OOM_FALLBACK_QUEUE", value = aws_batch_job_queue.oom_fallback.name },
    ]

    jobRoleArn = aws_iam_role.ecs_task.arn

    volumes = [
      {
        name = "scratch"
        host = { sourcePath = "/scratch" }
      },
    ]

    mountPoints = [
      {
        sourceVolume  = "scratch"
        containerPath = "/scratch"
        readOnly      = false
      },
    ]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.batch_download_align.name
        "awslogs-region"        = var.aws_region
        "awslogs-stream-prefix" = "download-align"
      }
    }
  })

  retry_strategy {
    attempts = 3

    evaluate_on_exit {
      on_status_reason = "Host EC2*" # Spot interruption
      action           = "RETRY"
    }

    evaluate_on_exit {
      on_exit_code = "137" # OOM kill — retry once; repeated OOM → oom-fallback-queue
      action       = "RETRY"
    }

    evaluate_on_exit {
      on_exit_code = "0" # Success — do not retry
      action       = "EXIT"
    }

    evaluate_on_exit {
      on_exit_code = "*" # Application error (data issue) — do not retry
      action       = "EXIT"
    }
  }

  timeout {
    # 2-hour timeout per spec: most samples finish in 20-40 min; 30 GB SRA files ~90 min
    attempt_duration_seconds = 7200
  }
}

# ---- OOM fallback (r6i.4xlarge, 16 vCPU / 120 GiB) ----
# For samples that persistently OOM on the main 64 GiB queue.
# Routed here by Step Functions Catch on exit code 137 after main queue exhausts retries.
resource "aws_batch_job_definition" "download_align_oom" {
  name = "star-download-align-oom"
  type = "container"

  container_properties = jsonencode({
    image = "${var.account_id}.dkr.ecr.${var.aws_region}.amazonaws.com/star-atlas:v1.0"

    resourceRequirements = [
      { type = "VCPU",   value = "16" },
      { type = "MEMORY", value = "120000" },
    ]

    command = [
      "/scripts/process_sample.sh",
      "Ref::sra_id",
      "Ref::tissue",
      "Ref::s3_bucket",
    ]

    environment = [
      { name = "AWS_DEFAULT_REGION", value = var.aws_region },
      { name = "DYNAMODB_TABLE",     value = aws_dynamodb_table.tracking.name },
      { name = "S3_INDEX_BUCKET",    value = aws_s3_bucket.index.bucket },
    ]

    jobRoleArn = aws_iam_role.ecs_task.arn

    volumes = [
      {
        name = "scratch"
        host = { sourcePath = "/scratch" }
      },
    ]

    mountPoints = [
      {
        sourceVolume  = "scratch"
        containerPath = "/scratch"
        readOnly      = false
      },
    ]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.batch_download_align.name
        "awslogs-region"        = var.aws_region
        "awslogs-stream-prefix" = "download-align-oom"
      }
    }
  })

  retry_strategy {
    attempts = 2 # One extra attempt on larger instance; further failure = data issue

    evaluate_on_exit {
      on_status_reason = "Host EC2*"
      action           = "RETRY"
    }

    evaluate_on_exit {
      on_exit_code = "0"
      action       = "EXIT"
    }

    evaluate_on_exit {
      on_exit_code = "*"
      action       = "EXIT"
    }
  }

  timeout {
    attempt_duration_seconds = 10800 # 3 hours; larger samples may need extra time
  }
}

# ---- DESeq2 normalization (m6i.large, 2 vCPU / 7 GiB) ----
# One job per tissue. Retried once with estimateSizeFactors(type="iterate") on failure.
# ASSUMPTION: The R script detects attempt number via AWS_BATCH_JOB_ATTEMPT env var
# and switches normalization method on attempt > 0.
resource "aws_batch_job_definition" "deseq2_normalize" {
  name = "star-deseq2-normalize"
  type = "container"

  container_properties = jsonencode({
    image = "${var.account_id}.dkr.ecr.${var.aws_region}.amazonaws.com/star-atlas:v1.0"

    resourceRequirements = [
      { type = "VCPU",   value = "2" },
      { type = "MEMORY", value = "7000" },
    ]

    command = [
      "/scripts/deseq2_normalize.R",
      "Ref::tissue",
      "Ref::s3_bucket",
      "Ref::filtered_manifest_key",
    ]

    environment = [
      { name = "AWS_DEFAULT_REGION", value = var.aws_region },
      { name = "DYNAMODB_TABLE",     value = aws_dynamodb_table.tracking.name },
    ]

    jobRoleArn = aws_iam_role.ecs_task.arn

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.batch_deseq2.name
        "awslogs-region"        = var.aws_region
        "awslogs-stream-prefix" = "deseq2"
      }
    }
  })

  retry_strategy {
    # 2 attempts total per spec: first with default normalization,
    # second with estimateSizeFactors(type="iterate") for convergence failures.
    attempts = 2

    evaluate_on_exit {
      on_status_reason = "Host EC2*"
      action           = "RETRY"
    }

    evaluate_on_exit {
      on_exit_code = "0"
      action       = "EXIT"
    }

    # Non-zero exit (R error / convergence failure) → retry once
    evaluate_on_exit {
      on_exit_code = "*"
      action       = "RETRY"
    }
  }

  timeout {
    attempt_duration_seconds = 3600 # DESeq2 on small count matrices is fast
  }
}
