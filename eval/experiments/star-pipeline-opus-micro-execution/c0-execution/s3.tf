################################################################################
# s3.tf
# Six S3 buckets matching the spec's Storage Architecture table, plus lifecycle
# rules and a shared bucket policy blocking public access on all buckets.
################################################################################

locals {
  # Bucket names include account+region to guarantee global uniqueness.
  bucket_suffix = "${data.aws_caller_identity.current.account_id}-${data.aws_region.current.name}"
}

# ──────────────────────────────────────────────────────────────────────────────
# 1. Input bucket  – sample manifests, STAR index archive  (permanent)
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_s3_bucket" "input" {
  bucket = "atlas-pipeline-input-${local.bucket_suffix}"
}

resource "aws_s3_bucket_public_access_block" "input" {
  bucket                  = aws_s3_bucket.input.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "input" {
  bucket = aws_s3_bucket.input.id
  versioning_configuration { status = "Enabled" }
}

# ──────────────────────────────────────────────────────────────────────────────
# 2. FASTQ bucket  – Stage 1 output; deleted after Stage 2 succeeds.
#    Assumption: The Step Functions workflow issues DeleteObject calls after each
#    sample's Stage 2 completes.  A 7-day expiry acts as a safety-net for orphaned
#    files (e.g. if the pipeline is aborted mid-run).
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_s3_bucket" "fastq" {
  bucket = "atlas-pipeline-fastq-${local.bucket_suffix}"
}

resource "aws_s3_bucket_public_access_block" "fastq" {
  bucket                  = aws_s3_bucket.fastq.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "fastq" {
  bucket = aws_s3_bucket.fastq.id

  rule {
    id     = "expire-orphaned-fastqs"
    status = "Enabled"

    filter { prefix = "" }

    expiration { days = 7 }
  }
}

# ──────────────────────────────────────────────────────────────────────────────
# 3. Counts bucket  – STAR ReadsPerGene.out.tab files  (permanent)
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_s3_bucket" "counts" {
  bucket = "atlas-pipeline-counts-${local.bucket_suffix}"
}

resource "aws_s3_bucket_public_access_block" "counts" {
  bucket                  = aws_s3_bucket.counts.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "counts" {
  bucket = aws_s3_bucket.counts.id

  rule {
    id     = "ia-after-30-days"
    status = "Enabled"

    filter { prefix = "" }

    transition {
      days          = 30
      storage_class = "INTELLIGENT_TIERING"
    }
  }
}

# ──────────────────────────────────────────────────────────────────────────────
# 4. Logs bucket  – per-sample logs, alignment metrics  (permanent)
#    Transition to Intelligent-Tiering after 30 days per spec.
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_s3_bucket" "logs" {
  bucket = "atlas-pipeline-logs-${local.bucket_suffix}"
}

resource "aws_s3_bucket_public_access_block" "logs" {
  bucket                  = aws_s3_bucket.logs.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "logs" {
  bucket = aws_s3_bucket.logs.id

  rule {
    id     = "logs-to-intelligent-tiering"
    status = "Enabled"

    filter { prefix = "" }

    transition {
      days          = 30
      storage_class = "INTELLIGENT_TIERING"
    }
  }
}

# ──────────────────────────────────────────────────────────────────────────────
# 5. Output bucket  – final normalised expression matrices  (permanent)
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_s3_bucket" "output" {
  bucket = "atlas-pipeline-output-${local.bucket_suffix}"
}

resource "aws_s3_bucket_public_access_block" "output" {
  bucket                  = aws_s3_bucket.output.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
