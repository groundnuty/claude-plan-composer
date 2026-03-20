locals {
  name_prefix = var.project_name

  # Instance types for the main download+align compute environment.
  # r6id preferred (free NVMe scratch), r6i/r7i/r5 as fallback per spec.
  main_instance_types = [
    "r6i.2xlarge",
    "r6id.2xlarge",
    "r7i.2xlarge",
    "r6a.2xlarge",
    "r7a.2xlarge",
    "r5.2xlarge",
    "r5a.2xlarge",
  ]

  # OOM fallback: r6i.4xlarge only (128 GiB, 16 vCPU) per spec
  oom_instance_types = ["r6i.4xlarge"]

  # DESeq2 normalization: m6i.large (8 GiB, 2 vCPU) per spec
  deseq2_instance_types = ["m6i.large"]
}
