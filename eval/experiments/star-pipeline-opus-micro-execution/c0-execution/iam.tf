################################################################################
# iam.tf
# IAM roles, policies, and instance profiles for:
#   1. AWS Batch – ECS instance role (EC2 instances in managed compute envs)
#   2. AWS Batch – service role
#   3. AWS Batch – Spot Fleet tagging role (required for SPOT compute envs)
#   4. AWS Batch – job role (containers' access to S3, DynamoDB, CloudWatch)
#   5. AWS Step Functions – execution role
#   6. AWS Lambda – execution role (shared across all three Lambda functions)
################################################################################

data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "batch_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["batch.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "ecs_tasks_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "states_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["states.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "lambda_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

# ──────────────────────────────────────────────────────────────────────────────
# 1. Batch ECS instance role + instance profile
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_iam_role" "batch_instance_role" {
  name               = "atlas-pipeline-batch-instance-role"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}

resource "aws_iam_role_policy_attachment" "batch_instance_ecs" {
  role       = aws_iam_role.batch_instance_role.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonEC2ContainerServiceforEC2Role"
}

resource "aws_iam_instance_profile" "batch_instance_profile" {
  name = "atlas-pipeline-batch-instance-profile"
  role = aws_iam_role.batch_instance_role.name
}

# ──────────────────────────────────────────────────────────────────────────────
# 2. Batch service role
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_iam_role" "batch_service_role" {
  name               = "atlas-pipeline-batch-service-role"
  assume_role_policy = data.aws_iam_policy_document.batch_assume.json
}

resource "aws_iam_role_policy_attachment" "batch_service" {
  role       = aws_iam_role.batch_service_role.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSBatchServiceRole"
}

# ──────────────────────────────────────────────────────────────────────────────
# 3. Spot Fleet tagging role  (required for SPOT compute environment type)
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_iam_role" "spot_fleet_role" {
  name = "atlas-pipeline-spot-fleet-role"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "spotfleet.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "spot_fleet_tagging" {
  role       = aws_iam_role.spot_fleet_role.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonEC2SpotFleetTaggingRole"
}

# ──────────────────────────────────────────────────────────────────────────────
# 4. Batch job role  (assumed by containers via ECS task role mechanism)
#    Grants access to S3 buckets, DynamoDB tracking table, and CloudWatch metrics.
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_iam_role" "batch_job_role" {
  name               = "atlas-pipeline-batch-job-role"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

data "aws_iam_policy_document" "batch_job_permissions" {
  # S3 – read input bucket (manifests, STAR index)
  statement {
    sid     = "S3ReadInput"
    actions = ["s3:GetObject", "s3:ListBucket"]
    resources = [
      aws_s3_bucket.input.arn,
      "${aws_s3_bucket.input.arn}/*",
    ]
  }

  # S3 – read/write FASTQ bucket (Stage 1 writes, Stage 2 reads, Stage 2 deletes)
  statement {
    sid     = "S3ReadWriteFastq"
    actions = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:ListBucket"]
    resources = [
      aws_s3_bucket.fastq.arn,
      "${aws_s3_bucket.fastq.arn}/*",
    ]
  }

  # S3 – write counts bucket (Stage 2 writes gene count files)
  statement {
    sid     = "S3WriteCounts"
    actions = ["s3:PutObject", "s3:GetObject", "s3:ListBucket"]
    resources = [
      aws_s3_bucket.counts.arn,
      "${aws_s3_bucket.counts.arn}/*",
    ]
  }

  # S3 – write logs bucket
  statement {
    sid     = "S3WriteLogs"
    actions = ["s3:PutObject", "s3:GetObject", "s3:ListBucket"]
    resources = [
      aws_s3_bucket.logs.arn,
      "${aws_s3_bucket.logs.arn}/*",
    ]
  }

  # S3 – write output bucket (Stage 3 writes normalised matrices)
  statement {
    sid     = "S3WriteOutput"
    actions = ["s3:PutObject", "s3:GetObject", "s3:ListBucket"]
    resources = [
      aws_s3_bucket.output.arn,
      "${aws_s3_bucket.output.arn}/*",
    ]
  }

  # DynamoDB – fine-grained status updates from within containers
  # (containers write fine-grained sub-states such as "downloading"/"aligning")
  statement {
    sid = "DynamoDBTracking"
    actions = [
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:GetItem",
    ]
    resources = [
      aws_dynamodb_table.tracking.arn,
    ]
  }

  # CloudWatch – emit custom metrics for per-tissue failure rate alarms
  statement {
    sid       = "CloudWatchMetrics"
    actions   = ["cloudwatch:PutMetricData"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "cloudwatch:namespace"
      values   = ["AtlasPipeline"]
    }
  }
}

resource "aws_iam_policy" "batch_job_permissions" {
  name   = "atlas-pipeline-batch-job-permissions"
  policy = data.aws_iam_policy_document.batch_job_permissions.json
}

resource "aws_iam_role_policy_attachment" "batch_job_permissions" {
  role       = aws_iam_role.batch_job_role.name
  policy_arn = aws_iam_policy.batch_job_permissions.arn
}

# ──────────────────────────────────────────────────────────────────────────────
# 5. Step Functions execution role
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_iam_role" "step_functions_role" {
  name               = "atlas-pipeline-step-functions-role"
  assume_role_policy = data.aws_iam_policy_document.states_assume.json
}

data "aws_iam_policy_document" "step_functions_permissions" {
  # Invoke Lambda functions
  statement {
    sid     = "InvokeLambda"
    actions = ["lambda:InvokeFunction"]
    resources = [
      aws_lambda_function.read_manifest.arn,
      aws_lambda_function.check_stage3_readiness.arn,
      aws_lambda_function.check_alignment_quality.arn,
    ]
  }

  # Submit, describe, and terminate Batch jobs
  statement {
    sid = "BatchJobManagement"
    actions = [
      "batch:SubmitJob",
      "batch:DescribeJobs",
      "batch:TerminateJob",
    ]
    resources = ["*"]
  }

  # EventBridge integration used by .sync Batch integration pattern
  statement {
    sid = "EventBridgeForBatchSync"
    actions = [
      "events:PutTargets",
      "events:PutRule",
      "events:DescribeRule",
    ]
    resources = [
      "arn:aws:events:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:rule/StepFunctionsGetEventsForBatchJobsRule",
    ]
  }

  # DynamoDB – macro-level status updates (queued, downloaded, etc.)
  statement {
    sid = "DynamoDBTracking"
    actions = [
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:GetItem",
    ]
    resources = [
      aws_dynamodb_table.tracking.arn,
    ]
  }

  # CloudWatch Logs – execution logging for the state machine
  statement {
    sid = "CloudWatchLogs"
    actions = [
      "logs:CreateLogDelivery",
      "logs:GetLogDelivery",
      "logs:UpdateLogDelivery",
      "logs:DeleteLogDelivery",
      "logs:ListLogDeliveries",
      "logs:PutResourcePolicy",
      "logs:DescribeResourcePolicies",
      "logs:DescribeLogGroups",
    ]
    resources = ["*"]
  }

  # X-Ray tracing
  statement {
    sid = "XRayTracing"
    actions = [
      "xray:PutTraceSegments",
      "xray:PutTelemetryRecords",
      "xray:GetSamplingRules",
      "xray:GetSamplingTargets",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_policy" "step_functions_permissions" {
  name   = "atlas-pipeline-step-functions-permissions"
  policy = data.aws_iam_policy_document.step_functions_permissions.json
}

resource "aws_iam_role_policy_attachment" "step_functions_permissions" {
  role       = aws_iam_role.step_functions_role.name
  policy_arn = aws_iam_policy.step_functions_permissions.arn
}

# ──────────────────────────────────────────────────────────────────────────────
# 6. Lambda execution role  (shared by all three Lambda functions)
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_iam_role" "lambda_role" {
  name               = "atlas-pipeline-lambda-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

# Basic Lambda execution (CloudWatch Logs)
resource "aws_iam_role_policy_attachment" "lambda_basic" {
  role       = aws_iam_role.lambda_role.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

# VPC networking (if Lambda runs inside the VPC)
resource "aws_iam_role_policy_attachment" "lambda_vpc" {
  role       = aws_iam_role.lambda_role.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

data "aws_iam_policy_document" "lambda_permissions" {
  # S3 – read manifest JSON files from input bucket
  statement {
    sid     = "S3ReadManifests"
    actions = ["s3:GetObject"]
    resources = [
      "${aws_s3_bucket.input.arn}/manifests/*",
    ]
  }

  # S3 – read STAR Log.final.out from logs bucket (check_alignment_quality)
  statement {
    sid     = "S3ReadLogs"
    actions = ["s3:GetObject"]
    resources = [
      "${aws_s3_bucket.logs.arn}/*",
    ]
  }

  # DynamoDB – query tracking table (check_stage3_readiness)
  statement {
    sid = "DynamoDBQuery"
    actions = [
      "dynamodb:Query",
      "dynamodb:GetItem",
    ]
    resources = [
      aws_dynamodb_table.tracking.arn,
      "${aws_dynamodb_table.tracking.arn}/index/*",
    ]
  }
}

resource "aws_iam_policy" "lambda_permissions" {
  name   = "atlas-pipeline-lambda-permissions"
  policy = data.aws_iam_policy_document.lambda_permissions.json
}

resource "aws_iam_role_policy_attachment" "lambda_permissions" {
  role       = aws_iam_role.lambda_role.name
  policy_arn = aws_iam_policy.lambda_permissions.arn
}
