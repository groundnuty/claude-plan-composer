"""
check_circuit_breaker Lambda

Implements the download failure circuit breaker per spec:
  "if >20% downloads fail in 10-min window, pause Step Functions Map state for 30 min"

This Lambda is called from within the Step Functions Map iterator before each
Batch job submission. If the circuit is open, the state machine inserts a 30-min
Wait state to allow NCBI rate limits to recover.

Metrics emitted by worker containers (namespace: StarAtlas/Pipeline):
  DownloadAttempts  — Counter: incremented at start of each download
  DownloadFailures  — Counter: incremented on HTTP 429 / connection refused from prefetch

ASSUMPTION: Workers emit these CloudWatch custom metrics using PutMetricData.
If no metric data is available for the lookback window (e.g., at pipeline start),
circuit_open=False is returned (fail open — allow downloads to proceed).

Input event: {} (no parameters required)

Output:
  {
    "circuit_open": false,
    "failure_rate": 0.05,
    "total_downloads": 120,
    "failed_downloads": 6,
    "wait_seconds": 0
  }

When circuit_open=True, wait_seconds=1800 (30 minutes per spec).
"""

import logging
import os
from datetime import datetime, timedelta, timezone

import boto3

logger = logging.getLogger(__name__)
logger.setLevel(logging.INFO)

cloudwatch = boto3.client("cloudwatch")

FAILURE_RATE_THRESHOLD = float(os.environ.get("FAILURE_RATE_THRESHOLD", "0.20"))
LOOKBACK_MINUTES = int(os.environ.get("LOOKBACK_MINUTES", "10"))
CIRCUIT_BREAKER_WAIT_SECONDS = int(os.environ.get("CIRCUIT_BREAKER_WAIT_SECONDS", "1800"))
METRIC_NAMESPACE = "StarAtlas/Pipeline"


def get_metric_sum(metric_name: str, start_time: datetime, end_time: datetime) -> float:
    """Fetch the sum of a CloudWatch metric over the given window."""
    response = cloudwatch.get_metric_statistics(
        Namespace=METRIC_NAMESPACE,
        MetricName=metric_name,
        StartTime=start_time,
        EndTime=end_time,
        Period=LOOKBACK_MINUTES * 60,
        Statistics=["Sum"],
    )
    datapoints = response.get("Datapoints", [])
    return sum(dp["Sum"] for dp in datapoints) if datapoints else 0.0


def handler(event, context):
    end_time = datetime.now(timezone.utc)
    start_time = end_time - timedelta(minutes=LOOKBACK_MINUTES)

    total_downloads = get_metric_sum("DownloadAttempts", start_time, end_time)
    failed_downloads = get_metric_sum("DownloadFailures", start_time, end_time)

    circuit_open = False
    failure_rate = 0.0

    if total_downloads > 0:
        failure_rate = failed_downloads / total_downloads
        if failure_rate > FAILURE_RATE_THRESHOLD:
            circuit_open = True
            logger.warning(
                "Circuit breaker OPEN: failure_rate=%.2f%% (%.0f/%.0f) in last %d min",
                failure_rate * 100, failed_downloads, total_downloads, LOOKBACK_MINUTES,
            )
        else:
            logger.info(
                "Circuit breaker CLOSED: failure_rate=%.2f%% (%.0f/%.0f)",
                failure_rate * 100, failed_downloads, total_downloads,
            )
    else:
        logger.info("No download metrics found in last %d min; circuit CLOSED", LOOKBACK_MINUTES)

    return {
        "circuit_open": circuit_open,
        "failure_rate": round(failure_rate, 4),
        "total_downloads": int(total_downloads),
        "failed_downloads": int(failed_downloads),
        # Step Functions Wait state uses this value when circuit_open=True
        "wait_seconds": CIRCUIT_BREAKER_WAIT_SECONDS if circuit_open else 0,
    }
