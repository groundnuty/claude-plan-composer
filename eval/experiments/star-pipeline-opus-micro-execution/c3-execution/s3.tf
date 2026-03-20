# ---- Main output bucket (~5 GiB per spec) ----
# Stores: GeneCounts per sample, STAR logs, filtered manifests, normalized matrices
# Expected S3 key layout (enforced by worker scripts, not Terraform):
#   s3://<bucket>/manifests/<tissue>.csv
#   s3://<bucket>/manifests/<tissue>_filtered.csv
#   s3://<bucket>/outputs/<tissue>/<sra_id>/GeneCounts
#   s3://<bucket>/outputs/<tissue>/<sra_id>/Log.final.out
#   s3://<bucket>/normalized/<tissue>/normalized_counts.tsv

resource "aws_s3_bucket" "output" {
  bucket = var.s3_bucket_name

  tags = {
    Name    = var.s3_bucket_name
    Purpose = "pipeline-output"
  }
}

resource "aws_s3_bucket_versioning" "output" {
  bucket = aws_s3_bucket.output.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "output" {
  bucket = aws_s3_bucket.output.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_public_access_block" "output" {
  bucket                  = aws_s3_bucket.output.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# ---- STAR genome index archive bucket (~30 GiB per spec) ----
# Stores: GRCh38 STAR index tarball (~$0.70/mo at S3 Standard pricing)
# Also used as fallback when pre-baked AMI strategy is not available.

resource "aws_s3_bucket" "index" {
  bucket = "${var.s3_bucket_name}-index"

  tags = {
    Name    = "${var.s3_bucket_name}-index"
    Purpose = "star-genome-index"
  }
}

resource "aws_s3_bucket_versioning" "index" {
  bucket = aws_s3_bucket.index.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "index" {
  bucket = aws_s3_bucket.index.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_public_access_block" "index" {
  bucket                  = aws_s3_bucket.index.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
