#!/usr/bin/env bash
# Deletes everything the Alaav stack created, and nothing else. Both S3 buckets are emptied first (CloudFormation
# can't delete a bucket that still has objects). Uses the same region and credentials logic as deploy.sh:
#   AWS_REGION=ap-southeast-2 ./scripts/teardown.sh
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=scripts/aws-env.sh
. scripts/aws-env.sh

bucket_of() {
  aws cloudformation describe-stack-resource --stack-name "$STACK" --region "$REGION" --logical-resource-id "$1" \
    --query StackResourceDetail.PhysicalResourceId --output text 2>/dev/null || true
}
for logical in WebBucket VoiceBucket; do
  BUCKET="$(bucket_of "$logical")"
  if [[ -n "$BUCKET" && "$BUCKET" != "None" ]]; then
    echo "==> Emptying $logical ($BUCKET)"
    aws s3 rm "s3://$BUCKET" --recursive --region "$REGION"
  fi
done
sam_cmd delete --stack-name "$STACK" --region "$REGION" --no-prompts
echo "Stack $STACK deleted from $REGION."
echo "The SAM artifacts bucket (aws-sam-cli-managed-default) is left alone: other projects in this account may use it."
