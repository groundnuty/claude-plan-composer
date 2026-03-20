# ===========================================================================
# AWS Batch — Service Role
# ===========================================================================

data "aws_iam_policy_document" "batch_service_assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["batch.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "batch_service" {
  name               = "${local.name_prefix}-batch-service-role"
  assume_role_policy = data.aws_iam_policy_document.batch_service_assume.json
}

resource "aws_iam_role_policy_attachment" "batch_service" {
  role       = aws_iam_role.batch_service.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSBatchServiceRole"
}

# ===========================================================================
# ECS Instance Role (attached to EC2 instances that run Batch containers)
# ===========================================================================

data "aws_iam_policy_document" "ecs_instance_assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "ecs_instance" {
  name               = "${local.name_prefix}-ecs-instance-role"
  assume_role_policy = data.aws_iam_policy_document.ecs_instance_assume.json
}

# Required for Batch-managed ECS instances
resource "aws_iam_role_policy_attachment" "ecs_instance_container_service" {
  role       = aws_iam_role.ecs_instance.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonEC2ContainerServiceforEC2Role"
}

# Instance profile wraps the role for EC2 attachment
resource "aws_iam_instance_profile" "ecs_instance" {
  name = "${local.name_prefix}-ecs-instance-profile"
  role = aws_iam_role.ecs_instance.name
}

# ===========================================================================
# ECS Task Role (granted to containers at runtime via jobRoleArn)
# ===========================================================================

data "aws_iam_policy_document" "ecs_task_assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "ecs_task" {
  name               = "${local.name_prefix}-ecs-task-role"
  assume_role_policy = data.aws_iam_policy_document.ecs_task_assume.json
}

# Shared worker policy: S3, DynamoDB, CloudWatch, ECR
data "aws_iam_policy_document" "worker" {
  statement {
    sid    = "S3OutputAccess"
    effect = "Allow"
    actions = [
      "s3:GetObject",
      "s3:PutObject",
      "s3:DeleteObject",
      "s3:ListBucket",
      "s3:HeadObject",
    ]
    resources = [
      aws_s3_bucket.output.arn,
      "${aws_s3_bucket.output.arn}/*",
      aws_s3_bucket.index.arn,
      "${aws_s3_bucket.index.arn}/*",
    ]
  }

  statement {
    sid    = "S3SRAPublicODP"
    effect = "Allow"
    actions = [
      "s3:GetObject",
      "s3:ListBucket",
    ]
    # ASSUMPTION: NCBI SRA Open Data Program bucket (sra-pub-run-odp) is the
    # preferred download source per spec ("use S3 direct copy instead of NCBI API")
    resources = [
      "arn:aws:s3:::sra-pub-run-odp",
      "arn:aws:s3:::sra-pub-run-odp/*",
    ]
  }

  statement {
    sid    = "DynamoDBTracking"
    effect = "Allow"
    actions = [
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:Query",
    ]
    resources = [
      aws_dynamodb_table.tracking.arn,
      "${aws_dynamodb_table.tracking.arn}/index/*",
    ]
  }

  statement {
    sid    = "CloudWatchCustomMetrics"
    effect = "Allow"
    actions = ["cloudwatch:PutMetricData"]
    # ASSUMPTION: workers emit custom metrics to StarAtlas/Pipeline namespace
    # (DownloadAttempts, DownloadFailures, AlignmentDuration, etc.)
    resources = ["*"]
  }

  statement {
    sid    = "ECRPull"
    effect = "Allow"
    actions = [
      "ecr:GetAuthorizationToken",
      "ecr:BatchCheckLayerAvailability",
      "ecr:GetDownloadUrlForLayer",
      "ecr:BatchGetImage",
    ]
    resources = ["*"] # ecr:GetAuthorizationToken requires *
  }
}

resource "aws_iam_policy" "worker" {
  name   = "${local.name_prefix}-worker-policy"
  policy = data.aws_iam_policy_document.worker.json
}

resource "aws_iam_role_policy_attachment" "ecs_task_worker" {
  role       = aws_iam_role.ecs_task.name
  policy_arn = aws_iam_policy.worker.arn
}

# Also attach worker policy to EC2 instance role (instance-level access for
# ECS agent and CloudWatch agent, separate from task-level jobRoleArn)
resource "aws_iam_role_policy_attachment" "ecs_instance_worker" {
  role       = aws_iam_role.ecs_instance.name
  policy_arn = aws_iam_policy.worker.arn
}

# ===========================================================================
# Lambda Execution Role
# ===========================================================================

data "aws_iam_policy_document" "lambda_assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "lambda_exec" {
  name               = "${local.name_prefix}-lambda-exec-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy_attachment" "lambda_basic_execution" {
  role       = aws_iam_role.lambda_exec.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

data "aws_iam_policy_document" "lambda_permissions" {
  statement {
    sid    = "S3ManifestsAndOutputs"
    effect = "Allow"
    actions = [
      "s3:GetObject",
      "s3:PutObject",
      "s3:ListBucket",
      "s3:HeadObject",
    ]
    resources = [
      aws_s3_bucket.output.arn,
      "${aws_s3_bucket.output.arn}/*",
    ]
  }

  statement {
    sid    = "DynamoDBTracking"
    effect = "Allow"
    actions = [
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:Query",
      "dynamodb:Scan",
    ]
    resources = [
      aws_dynamodb_table.tracking.arn,
      "${aws_dynamodb_table.tracking.arn}/index/*",
    ]
  }

  statement {
    sid      = "SNSAlerts"
    effect   = "Allow"
    actions  = ["sns:Publish"]
    resources = [aws_sns_topic.alerts.arn]
  }

  statement {
    sid    = "CloudWatchMetricsRead"
    effect = "Allow"
    actions = [
      "cloudwatch:PutMetricData",
      "cloudwatch:GetMetricStatistics",
      "cloudwatch:GetMetricData",
    ]
    resources = ["*"]
  }

  # Circuit breaker Lambda needs to signal back to Step Functions
  statement {
    sid    = "StepFunctionsCallback"
    effect = "Allow"
    actions = [
      "states:SendTaskSuccess",
      "states:SendTaskFailure",
      "states:SendTaskHeartbeat",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_policy" "lambda_permissions" {
  name   = "${local.name_prefix}-lambda-permissions"
  policy = data.aws_iam_policy_document.lambda_permissions.json
}

resource "aws_iam_role_policy_attachment" "lambda_permissions" {
  role       = aws_iam_role.lambda_exec.name
  policy_arn = aws_iam_policy.lambda_permissions.arn
}

# ===========================================================================
# Step Functions Execution Role
# ===========================================================================

data "aws_iam_policy_document" "sfn_assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["states.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "sfn_exec" {
  name               = "${local.name_prefix}-sfn-exec-role"
  assume_role_policy = data.aws_iam_policy_document.sfn_assume.json
}

data "aws_iam_policy_document" "sfn_permissions" {
  statement {
    sid    = "BatchSubmitAndDescribe"
    effect = "Allow"
    actions = [
      "batch:SubmitJob",
      "batch:DescribeJobs",
      "batch:TerminateJob",
    ]
    resources = ["*"]
  }

  # Step Functions uses EventBridge under the hood for .sync Batch integrations
  statement {
    sid    = "EventBridgeBatchSync"
    effect = "Allow"
    actions = [
      "events:PutTargets",
      "events:PutRule",
      "events:DescribeRule",
    ]
    resources = [
      "arn:aws:events:${var.aws_region}:${var.account_id}:rule/StepFunctionsGetEventsForBatchJobsRule",
    ]
  }

  statement {
    sid    = "LambdaInvoke"
    effect = "Allow"
    actions = ["lambda:InvokeFunction"]
    resources = [
      aws_lambda_function.read_manifest.arn,
      aws_lambda_function.quality_filter.arn,
      aws_lambda_function.check_circuit_breaker.arn,
    ]
  }

  statement {
    sid      = "SNSPublish"
    effect   = "Allow"
    actions  = ["sns:Publish"]
    resources = [aws_sns_topic.alerts.arn]
  }

  # Parent state machine starts child per-tissue executions (.sync:2 integration)
  # Using wildcard to avoid circular dependency between sfn role and sfn state machine
  statement {
    sid    = "StartChildExecutions"
    effect = "Allow"
    actions = [
      "states:StartExecution",
      "states:StopExecution",
      "states:DescribeExecution",
    ]
    resources = ["*"]
  }

  # Required for Express Workflows and execution syncing
  statement {
    sid    = "StepFunctionsSync"
    effect = "Allow"
    actions = [
      "states:DescribeStateMachineForExecution",
    ]
    resources = ["*"]
  }

  statement {
    sid    = "CloudWatchLogsDelivery"
    effect = "Allow"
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
}

resource "aws_iam_policy" "sfn_permissions" {
  name   = "${local.name_prefix}-sfn-permissions"
  policy = data.aws_iam_policy_document.sfn_permissions.json
}

resource "aws_iam_role_policy_attachment" "sfn_permissions" {
  role       = aws_iam_role.sfn_exec.name
  policy_arn = aws_iam_policy.sfn_permissions.arn
}
