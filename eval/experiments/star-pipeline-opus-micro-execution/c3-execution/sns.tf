# SNS topic for pipeline alerts:
#   - Too few samples (< 30) after quality filtering
#   - DESeq2 convergence failure after retries
#   - Per-tissue pipeline completion
#   - All-tissues completion
#   - CloudWatch alarm actions (job failure rate, download failure rate, spot interruption, spend)

resource "aws_sns_topic" "alerts" {
  name         = "${local.name_prefix}-alerts"
  display_name = "STAR-Atlas Pipeline Alerts"
}

resource "aws_sns_topic_subscription" "alerts_email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}
