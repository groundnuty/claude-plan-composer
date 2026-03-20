# VPC and networking for AWS Batch compute instances.
# ASSUMPTION: A dedicated VPC is created. Batch workers use public subnets with
# an Internet Gateway for access to NCBI, S3, ECR, and DynamoDB. For production
# hardening, replace public subnets with private subnets + NAT Gateway.

resource "aws_vpc" "main" {
  cidr_block           = var.vpc_cidr
  enable_dns_hostnames = true
  enable_dns_support   = true

  tags = {
    Name = "${local.name_prefix}-vpc"
  }
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id

  tags = {
    Name = "${local.name_prefix}-igw"
  }
}

data "aws_availability_zones" "available" {
  state = "available"
}

# Spread across up to 3 AZs for Spot availability
resource "aws_subnet" "public" {
  count = min(length(data.aws_availability_zones.available.names), 3)

  vpc_id                  = aws_vpc.main.id
  cidr_block              = cidrsubnet(var.vpc_cidr, 4, count.index)
  availability_zone       = data.aws_availability_zones.available.names[count.index]
  map_public_ip_on_launch = true

  tags = {
    Name = "${local.name_prefix}-public-${count.index + 1}"
  }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }

  tags = {
    Name = "${local.name_prefix}-public-rt"
  }
}

resource "aws_route_table_association" "public" {
  count = length(aws_subnet.public)

  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

# Security group for Batch worker EC2 instances.
# Outbound-only: workers pull from NCBI/SRA, push to S3, write to DynamoDB/CW.
# No inbound rules needed.
resource "aws_security_group" "batch" {
  name_prefix = "${local.name_prefix}-batch-"
  vpc_id      = aws_vpc.main.id
  description = "Batch worker instances — egress only"

  egress {
    description = "Allow all outbound (S3, NCBI, ECR, DynamoDB, CloudWatch)"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Name = "${local.name_prefix}-batch-sg"
  }

  lifecycle {
    create_before_destroy = true
  }
}
