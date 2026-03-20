# ECR repository for the star-atlas container image.
# The job definition references: ACCOUNT.dkr.ecr.us-east-1.amazonaws.com/star-atlas:v1.0

resource "aws_ecr_repository" "star_atlas" {
  name                 = "star-atlas"
  image_tag_mutability = "IMMUTABLE" # Prevent tag overwriting; versioned images only

  image_scanning_configuration {
    scan_on_push = true
  }

  tags = {
    Name = "star-atlas"
  }
}

resource "aws_ecr_lifecycle_policy" "star_atlas" {
  repository = aws_ecr_repository.star_atlas.name

  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Keep last 5 versioned (v*) images"
        selection = {
          tagStatus     = "tagged"
          tagPrefixList = ["v"]
          countType     = "imageCountMoreThan"
          countNumber   = 5
        }
        action = { type = "expire" }
      },
      {
        rulePriority = 2
        description  = "Expire untagged images after 7 days"
        selection = {
          tagStatus   = "untagged"
          countType   = "sinceImagePushed"
          countUnit   = "days"
          countNumber = 7
        }
        action = { type = "expire" }
      },
    ]
  })
}
