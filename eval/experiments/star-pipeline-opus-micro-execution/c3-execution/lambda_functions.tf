# Lambda function packaging: archive_file creates a zip from the Python source.
# The zip output_path is under lambda_zips/ which is gitignored at plan time
# but created by Terraform before upload.

data "archive_file" "read_manifest" {
  type        = "zip"
  output_path = "${path.module}/lambda_zips/read_manifest.zip"

  source {
    content  = file("${path.module}/lambda/read_manifest.py")
    filename = "handler.py"
  }
}

data "archive_file" "quality_filter" {
  type        = "zip"
  output_path = "${path.module}/lambda_zips/quality_filter.zip"

  source {
    content  = file("${path.module}/lambda/quality_filter.py")
    filename = "handler.py"
  }
}

data "archive_file" "check_circuit_breaker" {
  type        = "zip"
  output_path = "${path.module}/lambda_zips/check_circuit_breaker.zip"

  source {
    content  = file("${path.module}/lambda/check_circuit_breaker.py")
    filename = "handler.py"
  }
}

# CloudWatch log groups for Lambda functions
resource "aws_cloudwatch_log_group" "lambda_read_manifest" {
  name              = "/aws/lambda/${local.name_prefix}-read-manifest"
  retention_in_days = 14
}

resource "aws_cloudwatch_log_group" "lambda_quality_filter" {
  name              = "/aws/lambda/${local.name_prefix}-quality-filter"
  retention_in_days = 14
}

resource "aws_cloudwatch_log_group" "lambda_check_circuit_breaker" {
  name              = "/aws/lambda/${local.name_prefix}-check-circuit-breaker"
  retention_in_days = 14
}

# ---- read_manifest Lambda ----
resource "aws_lambda_function" "read_manifest" {
  function_name    = "${local.name_prefix}-read-manifest"
  description      = "Reads tissue manifest CSV from S3 and returns SRA ID list"
  filename         = data.archive_file.read_manifest.output_path
  source_code_hash = data.archive_file.read_manifest.output_base64sha256
  role             = aws_iam_role.lambda_exec.arn
  handler          = "handler.handler"
  runtime          = "python3.12"
  timeout          = 60
  memory_size      = 256

  environment {
    variables = {
      DYNAMODB_TABLE = aws_dynamodb_table.tracking.name
    }
  }

  depends_on = [
    aws_cloudwatch_log_group.lambda_read_manifest,
    aws_iam_role_policy_attachment.lambda_basic_execution,
  ]
}

# ---- quality_filter Lambda ----
resource "aws_lambda_function" "quality_filter" {
  function_name    = "${local.name_prefix}-quality-filter"
  description      = "Gates 1+2 quality filter: job completion and STAR mapping rate"
  filename         = data.archive_file.quality_filter.output_path
  source_code_hash = data.archive_file.quality_filter.output_base64sha256
  role             = aws_iam_role.lambda_exec.arn
  handler          = "handler.handler"
  runtime          = "python3.12"
  timeout          = 900  # Up to 15 min for large tissue batches (~400 samples)
  memory_size      = 512

  environment {
    variables = {
      DYNAMODB_TABLE         = aws_dynamodb_table.tracking.name
      MAPPING_RATE_THRESHOLD = "50.0"
      MIN_TOTAL_READS        = "1000000"
    }
  }

  depends_on = [
    aws_cloudwatch_log_group.lambda_quality_filter,
    aws_iam_role_policy_attachment.lambda_basic_execution,
  ]
}

# ---- check_circuit_breaker Lambda ----
resource "aws_lambda_function" "check_circuit_breaker" {
  function_name    = "${local.name_prefix}-check-circuit-breaker"
  description      = "Circuit breaker: checks download failure rate, returns open/closed signal"
  filename         = data.archive_file.check_circuit_breaker.output_path
  source_code_hash = data.archive_file.check_circuit_breaker.output_base64sha256
  role             = aws_iam_role.lambda_exec.arn
  handler          = "handler.handler"
  runtime          = "python3.12"
  timeout          = 30
  memory_size      = 128

  environment {
    variables = {
      FAILURE_RATE_THRESHOLD       = "0.20"
      LOOKBACK_MINUTES             = "10"
      CIRCUIT_BREAKER_WAIT_SECONDS = "1800"
    }
  }

  depends_on = [
    aws_cloudwatch_log_group.lambda_check_circuit_breaker,
    aws_iam_role_policy_attachment.lambda_basic_execution,
  ]
}
