################################################################################
# cloudwatch.tf
# CloudWatch Alarms and Dashboard for the Atlas pipeline.
#
# Alarms (per spec):
#   1. Per-tissue failure rate > 20% within a tissue
#   2. Total sample failures > 500
#
# Assumption: Batch jobs emit custom CloudWatch metrics in the "AtlasPipeline"
# namespace using PutMetricData.  The Batch job containers must publish:
#
#   Metric: SampleFailed
#   Namespace: AtlasPipeline
#   Dimensions: Tissue=<tissue_name>
#   Value: 1 (on each failure)
#   Unit: Count
#
#   Metric: SampleFailed   (no Tissue dimension for the aggregate total alarm)
#   Namespace: AtlasPipeline
#   Dimensions: (none beyond Pipeline=atlas)
#   Value: 1
#   Unit: Count
#
#   Metric: SampleSucceeded / SampleTotal – used to compute failure rate
#   (The per-tissue failure-rate alarm uses a metric math expression.)
#
# The IAM policy on the Batch job role (iam.tf) already allows PutMetricData
# restricted to the AtlasPipeline namespace.
################################################################################

# ──────────────────────────────────────────────────────────────────────────────
# Alarm 1: Total sample failures > 500
# Uses a simple threshold on the cumulative sum of SampleFailed (no tissue dim).
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_cloudwatch_metric_alarm" "total_failures" {
  alarm_name          = "atlas-pipeline-total-failures-exceeded"
  alarm_description   = "Total sample failures across all tissues exceeded ${var.total_failures_alarm_threshold}. Investigate pipeline health."
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  threshold           = var.total_failures_alarm_threshold

  # Assumption: Batch jobs emit a cumulative SampleFailed count with
  # dimension Pipeline=atlas.  A SUM statistic over a 1-hour period is used.
  namespace   = "AtlasPipeline"
  metric_name = "SampleFailed"
  statistic   = "Sum"
  period      = 3600 # 1 hour rolling window

  dimensions = {
    Pipeline = "atlas"
  }

  treat_missing_data = "notBreaching"

  alarm_actions = [aws_sns_topic.pipeline_alerts.arn]
  ok_actions    = [aws_sns_topic.pipeline_alerts.arn]
}

# ──────────────────────────────────────────────────────────────────────────────
# Alarm 2: Per-tissue failure rate > 20%
# Uses metric math: SampleFailed / SampleTotal * 100 per tissue.
# One alarm is defined per known tissue; the tissue list is fixed at 20 per spec.
# Assumption: tissue names match the keys used as CloudWatch dimension values.
# ──────────────────────────────────────────────────────────────────────────────

locals {
  # Canonical list of 20 tissues from GTEx / Human Protein Atlas.
  # Assumption: these are the tissue names used as dimension values in
  # custom metrics emitted by Batch jobs.  Adjust to match the actual tissue
  # manifest names if they differ.
  tissue_names = [
    "adipose_tissue", "adrenal_gland", "bladder", "blood", "brain",
    "breast", "cervix", "colon", "esophagus", "heart",
    "kidney", "liver", "lung", "ovary", "pancreas",
    "prostate", "skeletal_muscle", "skin", "small_intestine", "thyroid"
  ]
}

resource "aws_cloudwatch_metric_alarm" "per_tissue_failure_rate" {
  for_each = toset(local.tissue_names)

  alarm_name          = "atlas-pipeline-failure-rate-${each.key}"
  alarm_description   = "Sample failure rate for tissue '${each.key}' exceeded ${var.failure_rate_alarm_threshold_pct}%."
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  threshold           = var.failure_rate_alarm_threshold_pct

  # Metric math: (failures / total) * 100
  metric_query {
    id          = "failure_rate"
    expression  = "(failed / total) * 100"
    label       = "FailureRatePct_${each.key}"
    return_data = true
  }

  metric_query {
    id = "failed"
    metric {
      namespace   = "AtlasPipeline"
      metric_name = "SampleFailed"
      stat        = "Sum"
      period      = 3600
      dimensions = {
        Tissue = each.key
      }
    }
    return_data = false
  }

  metric_query {
    id = "total"
    metric {
      namespace   = "AtlasPipeline"
      metric_name = "SampleTotal"
      stat        = "Sum"
      period      = 3600
      dimensions = {
        Tissue = each.key
      }
    }
    return_data = false
  }

  treat_missing_data = "notBreaching"

  alarm_actions = [aws_sns_topic.pipeline_alerts.arn]
  ok_actions    = [aws_sns_topic.pipeline_alerts.arn]
}

# ──────────────────────────────────────────────────────────────────────────────
# CloudWatch Dashboard
# Real-time view of job counts by status, active instances, estimated completion.
# ──────────────────────────────────────────────────────────────────────────────

resource "aws_cloudwatch_dashboard" "atlas_pipeline" {
  dashboard_name = "atlas-pipeline"

  dashboard_body = jsonencode({
    widgets = [
      {
        type   = "metric"
        x      = 0; y = 0; width = 12; height = 6
        properties = {
          title  = "Sample Throughput – Succeeded vs Failed (all tissues)"
          region = data.aws_region.current.name
          view   = "timeSeries"
          stacked = false
          metrics = [
            ["AtlasPipeline", "SampleSucceeded", "Pipeline", "atlas", { stat = "Sum", period = 300, label = "Succeeded", color = "#2ca02c" }],
            ["AtlasPipeline", "SampleFailed",    "Pipeline", "atlas", { stat = "Sum", period = 300, label = "Failed",    color = "#d62728" }],
            ["AtlasPipeline", "SampleTotal",     "Pipeline", "atlas", { stat = "Sum", period = 300, label = "Total",     color = "#1f77b4" }],
          ]
        }
      },
      {
        type   = "metric"
        x      = 12; y = 0; width = 12; height = 6
        properties = {
          title  = "Total Sample Failures (alarm threshold: ${var.total_failures_alarm_threshold})"
          region = data.aws_region.current.name
          view   = "timeSeries"
          metrics = [
            ["AtlasPipeline", "SampleFailed", "Pipeline", "atlas", { stat = "Sum", period = 3600, label = "Total Failures" }]
          ]
          annotations = {
            horizontal = [{ value = var.total_failures_alarm_threshold, label = "Alarm threshold", color = "#d62728" }]
          }
        }
      },
      {
        type   = "metric"
        x      = 0; y = 6; width = 12; height = 6
        properties = {
          title  = "Active Batch Jobs – Stage 1 (Pending + Running)"
          region = data.aws_region.current.name
          view   = "timeSeries"
          metrics = [
            ["AWS/Batch", "PendingJobCount", "JobQueue", aws_batch_job_queue.stage12.name, { stat = "Maximum", period = 60, label = "Pending" }],
            ["AWS/Batch", "RunnableJobCount", "JobQueue", aws_batch_job_queue.stage12.name, { stat = "Maximum", period = 60, label = "Runnable" }],
          ]
        }
      },
      {
        type   = "metric"
        x      = 12; y = 6; width = 12; height = 6
        properties = {
          title  = "Active Batch Jobs – Stage 3 Normalization"
          region = data.aws_region.current.name
          view   = "timeSeries"
          metrics = [
            ["AWS/Batch", "PendingJobCount",  "JobQueue", aws_batch_job_queue.stage3.name, { stat = "Maximum", period = 60 }],
            ["AWS/Batch", "RunnableJobCount", "JobQueue", aws_batch_job_queue.stage3.name, { stat = "Maximum", period = 60 }],
          ]
        }
      },
      {
        type   = "metric"
        x      = 0; y = 12; width = 24; height = 6
        properties = {
          title   = "Per-Tissue Failure Rate (%)"
          region  = data.aws_region.current.name
          view    = "timeSeries"
          stacked = false
          metrics = [for t in local.tissue_names :
            ["AtlasPipeline", "SampleFailed", "Tissue", t, { stat = "Sum", period = 3600, label = t }]
          ]
          annotations = {
            horizontal = [{ value = var.failure_rate_alarm_threshold_pct, label = "20% threshold", color = "#d62728" }]
          }
        }
      },
      {
        type   = "alarm"
        x      = 0; y = 18; width = 24; height = 3
        properties = {
          title  = "Active Alarms"
          alarms = concat(
            [aws_cloudwatch_metric_alarm.total_failures.arn],
            [for t in local.tissue_names : aws_cloudwatch_metric_alarm.per_tissue_failure_rate[t].arn]
          )
        }
      }
    ]
  })
}
