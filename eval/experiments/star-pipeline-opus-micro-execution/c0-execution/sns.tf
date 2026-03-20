################################################################################
# sns.tf
# SNS topic for pipeline alerts.  CloudWatch alarms publish to this topic.
# An email subscription is created from var.alert_email.
#
# Assumption: Slack integration (mentioned in spec) is out of scope for IaC;
# a Slack webhook can be wired to this same SNS topic via an AWS Chatbot
# or Lambda subscriber created outside this module.
################################################################################

resource "aws_sns_topic" "pipeline_alerts" {
  name = "atlas-pipeline-alerts"

  tags = {
    Name = "atlas-pipeline-alerts"
  }
}

resource "aws_sns_topic_subscription" "email_alert" {
  topic_arn = aws_sns_topic.pipeline_alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}
