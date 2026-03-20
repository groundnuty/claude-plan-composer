# Launch template shared by all Batch compute environments.
#
# Key responsibilities:
# 1. Mount NVMe instance store as /scratch when available (r6id instances).
#    r6id.2xlarge ships with 474 GiB NVMe — zero additional cost.
# 2. Fall back to the EBS gp3 volume (/dev/xvdf) when NVMe is absent (r6i, r5, etc.).
# 3. Enable IMDSv2 (required by ECS agent on AL2023).
# 4. Tag instances and volumes for cost attribution.
#
# ASSUMPTION: A single launch template is used across all instance types.
# A per-family template would allow skipping EBS attachment on r6id, but
# adds operational complexity. The EBS volume is unused on r6id instances
# (NVMe is preferred) but incurs no meaningful cost while idle.

resource "aws_launch_template" "batch_workers" {
  name_prefix = "${local.name_prefix}-batch-workers-"
  description = "STAR-Atlas Batch worker: NVMe/EBS scratch + IMDSv2"

  # User data: detect and mount NVMe instance store if present;
  # otherwise /scratch uses the attached EBS gp3 volume.
  user_data = base64encode(<<-EOT
    #!/bin/bash
    set -euo pipefail

    SCRATCH_DIR=/scratch
    mkdir -p "$SCRATCH_DIR"

    # Find an unformatted NVMe block device (instance store on r6id/r5d/etc.)
    NVME_DEV=""
    for dev in /dev/nvme1n1 /dev/nvme2n1 /dev/nvme3n1; do
      if [ -b "$dev" ]; then
        # Check if the device has no filesystem (blkid returns empty for unformatted)
        if ! blkid "$dev" > /dev/null 2>&1; then
          NVME_DEV="$dev"
          break
        fi
      fi
    done

    if [ -n "$NVME_DEV" ]; then
      echo "Formatting $NVME_DEV as XFS for /scratch (NVMe instance store)"
      mkfs -t xfs "$NVME_DEV"
      mount "$NVME_DEV" "$SCRATCH_DIR"
      echo "$NVME_DEV $SCRATCH_DIR xfs defaults,noatime 0 0" >> /etc/fstab
    else
      # Fall back to EBS gp3 volume attached as /dev/xvdf
      EBS_DEV=/dev/xvdf
      if [ -b "$EBS_DEV" ] && ! blkid "$EBS_DEV" > /dev/null 2>&1; then
        echo "Formatting $EBS_DEV as XFS for /scratch (EBS gp3 fallback)"
        mkfs -t xfs "$EBS_DEV"
        mount "$EBS_DEV" "$SCRATCH_DIR"
        echo "$EBS_DEV $SCRATCH_DIR xfs defaults,noatime 0 0" >> /etc/fstab
      else
        echo "WARNING: No unformatted block device found; /scratch will use root EBS."
      fi
    fi

    chmod 1777 "$SCRATCH_DIR"
    echo "Scratch directory ready: $(df -h $SCRATCH_DIR | tail -1)"
  EOT
  )

  # 500 GiB gp3 EBS volume for scratch on non-NVMe instance types (r6i, r5, etc.).
  # On r6id instances this volume is attached but unused (NVMe is preferred).
  # ASSUMPTION: 500 GiB matches spec ("500 GiB EBS" in storage table).
  block_device_mappings {
    device_name = "/dev/xvdf"
    ebs {
      volume_size           = 500
      volume_type           = "gp3"
      iops                  = 3000
      throughput            = 250
      delete_on_termination = true
      encrypted             = true
    }
  }

  # IMDSv2 required: hop limit 2 allows container-level metadata access
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
  }

  monitoring {
    enabled = true # Detailed CloudWatch monitoring (1-min intervals)
  }

  tag_specifications {
    resource_type = "instance"
    tags = {
      Name    = "${local.name_prefix}-batch-worker"
      Project = var.project_name
    }
  }

  tag_specifications {
    resource_type = "volume"
    tags = {
      Name    = "${local.name_prefix}-batch-worker-ebs"
      Project = var.project_name
    }
  }

  lifecycle {
    create_before_destroy = true
  }
}
