################################################################################
# lambda.tf
# Three Lambda functions used by the Step Functions state machine:
#   1. read_manifest          – reads tissue manifest JSON from S3
#   2. check_stage3_readiness – counts aligned samples before Stage 3
#   3. check_alignment_quality – parses STAR Log.final.out, classifies sample
#
# Zip archives are built from the lambda/ source directory at plan time.
################################################################################

# ──────────────────────────────────────────────────────────────────────────────
# Zip archives (built from local Python source)
# ──────────────────────────────────────────────────────────────────────────────

data "archive_file" "read_manifest" {
  type        = "zip"
  source_file = "${path.module}/lambda/read_manifest/index.py"
  output_path = "${path.module}/lambda/read_manifest.zip"
}

data "archive_file" "check_stage3_readiness" {
  type        = "zip"
  source_file = "${path.module}/lambda/check_stage3_readiness/index.py"
  output_path = "${path.module}/lambda/check_stage3_readiness.zip"
}

data "archive_file" "check_alignment_quality" {
  type        = "zip"
  source_file = "${path.module}/lambda/check_alignment_quality/index.py"
  output_path = "${path.module}/lambda/check_alignment_quality.zip"
}

# ──────────────────────────────────────────────────────────────────────────────
# CloudWatch Log groups for Lambda functions
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_cloudwatch_log_group" "lambda_read_manifest" {
  name              = "/aws/lambda/atlas-pipeline-read-manifest"
  retention_in_days = 30
}

resource "aws_cloudwatch_log_group" "lambda_check_stage3_readiness" {
  name              = "/aws/lambda/atlas-pipeline-check-stage3-readiness"
  retention_in_days = 30
}

resource "aws_cloudwatch_log_group" "lambda_check_alignment_quality" {
  name              = "/aws/lambda/atlas-pipeline-check-alignment-quality"
  retention_in_days = 30
}

# ──────────────────────────────────────────────────────────────────────────────
# Lambda functions
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_lambda_function" "read_manifest" {
  function_name    = "atlas-pipeline-read-manifest"
  description      = "Reads tissue sample manifest from S3; returns sample list for SF Map state."
  role             = aws_iam_role.lambda_role.arn
  runtime          = "python3.12"
  handler          = "index.handler"
  filename         = data.archive_file.read_manifest.output_path
  source_code_hash = data.archive_file.read_manifest.output_base64sha256

  timeout     = 30  # manifests are small JSON files
  memory_size = 256

  environment {
    variables = {
      LOG_LEVEL = "INFO"
    }
  }

  depends_on = [aws_cloudwatch_log_group.lambda_read_manifest]
}

resource "aws_lambda_function" "check_stage3_readiness" {
  function_name    = "atlas-pipeline-check-stage3-readiness"
  description      = "Counts aligned samples in DynamoDB; decides whether Stage 3 can run."
  role             = aws_iam_role.lambda_role.arn
  runtime          = "python3.12"
  handler          = "index.handler"
  filename         = data.archive_file.check_stage3_readiness.output_path
  source_code_hash = data.archive_file.check_stage3_readiness.output_base64sha256

  timeout     = 60  # DynamoDB query, may paginate
  memory_size = 256

  environment {
    variables = {
      LOG_LEVEL = "INFO"
    }
  }

  depends_on = [aws_cloudwatch_log_group.lambda_check_stage3_readiness]
}

resource "aws_lambda_function" "check_alignment_quality" {
  function_name    = "atlas-pipeline-check-alignment-quality"
  description      = "Reads STAR Log.final.out from S3; classifies sample alignment quality."
  role             = aws_iam_role.lambda_role.arn
  runtime          = "python3.12"
  handler          = "index.handler"
  filename         = data.archive_file.check_alignment_quality.output_path
  source_code_hash = data.archive_file.check_alignment_quality.output_base64sha256

  timeout     = 30  # log files are small text files
  memory_size = 256

  environment {
    variables = {
      LOG_LEVEL = "INFO"
    }
  }

  depends_on = [aws_cloudwatch_log_group.lambda_check_alignment_quality]
}
