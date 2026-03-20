# ===========================================================================
# CloudWatch Dashboard
# ===========================================================================
# Widgets per spec:
#   - Batch metrics: submitted/pending/running/succeeded/failed per queue
#   - Custom metrics: download duration, alignment duration, mapping rate
#   - EC2 Spot: interruption count, instance type distribution
#   - Cost: running spend vs budget (Cost Explorer widget)
#   - Progress: samples completed per tissue (via DynamoDB GSI query)
#
# ASSUMPTION: Custom metrics (download/alignment duration, mapping rate,
# spot interruption count) are emitted by worker containers into the
# StarAtlas/Pipeline CloudWatch namespace. The dashboard widgets reference
# this namespace.

resource "aws_cloudwatch_dashboard" "main" {
  dashboard_name = "${local.name_prefix}-pipeline"

  dashboard_body = jsonencode({
    widgets = [

      # ── Batch job counts — main queue ─────────────────────────────────
      {
        type   = "metric"
        x      = 0
        y      = 0
        width  = 12
        height = 6
        properties = {
          title  = "Batch Jobs — Main Queue"
          region = var.aws_region
          metrics = [
            ["AWS/Batch", "SubmittedJobCount", "JobQueue", aws_batch_job_queue.main.name],
            ["AWS/Batch", "PendingJobCount",   "JobQueue", aws_batch_job_queue.main.name],
            ["AWS/Batch", "RunnableJobCount",  "JobQueue", aws_batch_job_queue.main.name],
            ["AWS/Batch", "StartingJobCount",  "JobQueue", aws_batch_job_queue.main.name],
            ["AWS/Batch", "RunningJobCount",   "JobQueue", aws_batch_job_queue.main.name],
            ["AWS/Batch", "SucceededJobCount", "JobQueue", aws_batch_job_queue.main.name],
            ["AWS/Batch", "FailedJobCount",    "JobQueue", aws_batch_job_queue.main.name],
          ]
          view   = "timeSeries"
          period = 300
          stat   = "Sum"
        }
      },

      # ── Batch job counts — OOM fallback & DESeq2 queues ───────────────
      {
        type   = "metric"
        x      = 12
        y      = 0
        width  = 12
        height = 6
        properties = {
          title  = "Batch Jobs — OOM Fallback & DESeq2 Queues"
          region = var.aws_region
          metrics = [
            ["AWS/Batch", "RunningJobCount",   "JobQueue", aws_batch_job_queue.oom_fallback.name],
            ["AWS/Batch", "FailedJobCount",    "JobQueue", aws_batch_job_queue.oom_fallback.name],
            ["AWS/Batch", "SucceededJobCount", "JobQueue", aws_batch_job_queue.oom_fallback.name],
            ["AWS/Batch", "RunningJobCount",   "JobQueue", aws_batch_job_queue.deseq2.name],
            ["AWS/Batch", "SucceededJobCount", "JobQueue", aws_batch_job_queue.deseq2.name],
          ]
          view   = "timeSeries"
          period = 300
          stat   = "Sum"
        }
      },

      # ── Download duration ──────────────────────────────────────────────
      {
        type   = "metric"
        x      = 0
        y      = 6
        width  = 8
        height = 6
        properties = {
          title  = "Download Duration (seconds)"
          region = var.aws_region
          metrics = [
            ["StarAtlas/Pipeline", "DownloadDurationSeconds", { stat = "p50", label = "p50" }],
            ["StarAtlas/Pipeline", "DownloadDurationSeconds", { stat = "p90", label = "p90" }],
            ["StarAtlas/Pipeline", "DownloadDurationSeconds", { stat = "p99", label = "p99" }],
          ]
          view   = "timeSeries"
          period = 300
        }
      },

      # ── Alignment duration ─────────────────────────────────────────────
      {
        type   = "metric"
        x      = 8
        y      = 6
        width  = 8
        height = 6
        properties = {
          title  = "Alignment Duration (seconds)"
          region = var.aws_region
          metrics = [
            ["StarAtlas/Pipeline", "AlignmentDurationSeconds", { stat = "p50", label = "p50" }],
            ["StarAtlas/Pipeline", "AlignmentDurationSeconds", { stat = "p90", label = "p90" }],
            ["StarAtlas/Pipeline", "AlignmentDurationSeconds", { stat = "p99", label = "p99" }],
          ]
          view   = "timeSeries"
          period = 300
        }
      },

      # ── STAR mapping rate ──────────────────────────────────────────────
      {
        type   = "metric"
        x      = 16
        y      = 6
        width  = 8
        height = 6
        properties = {
          title  = "STAR Mapping Rate (%)"
          region = var.aws_region
          metrics = [
            ["StarAtlas/Pipeline", "MappingRatePct", { stat = "p50", label = "median" }],
            ["StarAtlas/Pipeline", "MappingRatePct", { stat = "p10", label = "p10" }],
          ]
          view   = "timeSeries"
          period = 300
          yAxis  = { left = { min = 0, max = 100 } }
        }
      },

      # ── Spot interruptions & download failures ─────────────────────────
      {
        type   = "metric"
        x      = 0
        y      = 12
        width  = 12
        height = 6
        properties = {
          title  = "Spot Interruptions & Download Failures"
          region = var.aws_region
          metrics = [
            ["StarAtlas/Pipeline", "SpotInterruptionCount", { stat = "Sum", label = "Spot Interruptions" }],
            ["StarAtlas/Pipeline", "DownloadFailures",      { stat = "Sum", label = "Download Failures" }],
            ["StarAtlas/Pipeline", "DownloadAttempts",      { stat = "Sum", label = "Download Attempts" }],
          ]
          view   = "timeSeries"
          period = 300
        }
      },

      # ── Samples completed per tissue ───────────────────────────────────
      # ASSUMPTION: Workers emit StarAtlas/Pipeline::SamplesComplete with a
      # Tissue dimension after each successful DynamoDB COMPLETE write.
      # CloudWatch cannot query DynamoDB directly; this metric is the bridge.
      {
        type   = "metric"
        x      = 12
        y      = 12
        width  = 12
        height = 6
        properties = {
          title  = "Samples Completed per Tissue"
          region = var.aws_region
          metrics = [
            for tissue in var.tissues :
            ["StarAtlas/Pipeline", "SamplesComplete", "Tissue", tissue, { stat = "Maximum", label = tissue }]
          ]
          view   = "timeSeries"
          period = 300
        }
      },

    ]
  })
}

# ===========================================================================
# CloudWatch Alarms
# ===========================================================================

# ---- Alarm 1: Job failure rate > 10% in 1 hour ----
# Metric math: FailedJobCount / (FailedJobCount + SucceededJobCount) * 100
# Period = 3600 seconds (1 hour) per spec.

resource "aws_cloudwatch_metric_alarm" "job_failure_rate" {
  alarm_name          = "${local.name_prefix}-job-failure-rate"
  alarm_description   = "Batch job failure rate exceeded 10% in the last hour. Investigate failed jobs in the main queue."
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  threshold           = 10
  treat_missing_data  = "notBreaching"

  alarm_actions = [aws_sns_topic.alerts.arn]
  ok_actions    = [aws_sns_topic.alerts.arn]

  metric_query {
    id          = "failed"
    return_data = false
    metric {
      namespace   = "AWS/Batch"
      metric_name = "FailedJobCount"
      dimensions  = { JobQueue = aws_batch_job_queue.main.name }
      period      = 3600
      stat        = "Sum"
    }
  }

  metric_query {
    id          = "succeeded"
    return_data = false
    metric {
      namespace   = "AWS/Batch"
      metric_name = "SucceededJobCount"
      dimensions  = { JobQueue = aws_batch_job_queue.main.name }
      period      = 3600
      stat        = "Sum"
    }
  }

  metric_query {
    id          = "failure_rate_pct"
    expression  = "100 * failed / (failed + succeeded + 0.001)"
    label       = "Job Failure Rate %"
    return_data = true
  }
}

# ---- Alarm 2: Download failure rate > 20% in 10 minutes ----
# This alarm fires for operator visibility. The circuit breaker Lambda
# independently pauses downloads when the same threshold is crossed.
# ASSUMPTION: Workers emit DownloadAttempts and DownloadFailures custom metrics.

resource "aws_cloudwatch_metric_alarm" "download_failure_rate" {
  alarm_name          = "${local.name_prefix}-download-failure-rate"
  alarm_description   = "Download failure rate exceeded 20% in 10 minutes. NCBI may be rate-limiting. Circuit breaker will auto-pause downloads for 30 min."
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  threshold           = 20
  treat_missing_data  = "notBreaching"

  alarm_actions = [aws_sns_topic.alerts.arn]
  ok_actions    = [aws_sns_topic.alerts.arn]

  metric_query {
    id          = "dl_failed"
    return_data = false
    metric {
      namespace   = "StarAtlas/Pipeline"
      metric_name = "DownloadFailures"
      period      = 600
      stat        = "Sum"
    }
  }

  metric_query {
    id          = "dl_total"
    return_data = false
    metric {
      namespace   = "StarAtlas/Pipeline"
      metric_name = "DownloadAttempts"
      period      = 600
      stat        = "Sum"
    }
  }

  metric_query {
    id          = "dl_failure_rate_pct"
    expression  = "100 * dl_failed / (dl_total + 0.001)"
    label       = "Download Failure Rate %"
    return_data = true
  }
}

# ---- Alarm 3: Spot interruption rate > 30% in 1 hour ----
# High interruption rate suggests current Spot pools are exhausted.
# Action: consider enabling On-Demand fallback queue.
# ASSUMPTION: Workers emit SpotInterruptionCount and SpotAttempts metrics.

resource "aws_cloudwatch_metric_alarm" "spot_interruption_rate" {
  alarm_name          = "${local.name_prefix}-spot-interruption-rate"
  alarm_description   = "Spot interruption rate exceeded 30% in the last hour. Consider enabling On-Demand fallback queue."
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  threshold           = 30
  treat_missing_data  = "notBreaching"

  alarm_actions = [aws_sns_topic.alerts.arn]
  ok_actions    = [aws_sns_topic.alerts.arn]

  metric_query {
    id          = "interruptions"
    return_data = false
    metric {
      namespace   = "StarAtlas/Pipeline"
      metric_name = "SpotInterruptionCount"
      period      = 3600
      stat        = "Sum"
    }
  }

  metric_query {
    id          = "spot_attempts"
    return_data = false
    metric {
      namespace   = "StarAtlas/Pipeline"
      metric_name = "SpotAttempts"
      period      = 3600
      stat        = "Sum"
    }
  }

  metric_query {
    id          = "interruption_rate_pct"
    expression  = "100 * interruptions / (spot_attempts + 0.001)"
    label       = "Spot Interruption Rate %"
    return_data = true
  }
}

# ---- Alarm 4: Daily spend > $500 ----
# AWS/Billing metrics are only available in us-east-1.
# ASSUMPTION: The AWS account has "Receive Billing Alerts" enabled under
# Billing Preferences. Without this, EstimatedCharges metrics are not published.

resource "aws_cloudwatch_metric_alarm" "daily_spend" {
  alarm_name          = "${local.name_prefix}-daily-spend"
  alarm_description   = "Estimated charges exceeded $${var.daily_spend_threshold}. Review running Batch jobs and consider pausing."
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  threshold           = var.daily_spend_threshold
  treat_missing_data  = "notBreaching"

  namespace   = "AWS/Billing"
  metric_name = "EstimatedCharges"
  dimensions = {
    Currency = "USD"
  }
  # AWS publishes billing metrics ~3 times per day; 86400s period catches the daily max
  period    = 86400
  statistic = "Maximum"

  alarm_actions = [aws_sns_topic.alerts.arn]
}
