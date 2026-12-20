#!/usr/bin/env bash
# One-command deploy: test → bundle Lambda → sam deploy → build web → upload to S3 → invalidate CloudFront → seed demo → smoke test.
# Run from anywhere in the repo, on macOS (bash 3.2 is fine) or Linux. The app runs on AWS; this machine only deploys it.
#
#   AWS_REGION=ap-southeast-2 ./scripts/deploy.sh
#   AWS_REGION=ap-southeast-2 ALERT_EMAIL=you@example.com CARETAKER_EMAIL=you+caretaker@example.com ./scripts/deploy.sh
#
# Release target: Sydney, APAC Nova Lite. Set VITE_CARTO_KEY before building.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=scripts/aws-env.sh
. scripts/aws-env.sh
for tool in npm curl python3; do command -v "$tool" >/dev/null || { echo "$tool is required (python3 is used by smoke.sh)"; exit 1; }; done

echo "==> Pre-flight checks"
LIMIT=$(aws lambda get-account-settings --region "$REGION" --query 'AccountLimit.ConcurrentExecutions' --output text)
if [[ "$LIMIT" -lt 100 ]]; then
  echo "  ! Lambda concurrency limit in $REGION is $LIMIT. The 50-request double-booking check needs more:"
  echo "    request an increase in Service Quotas > AWS Lambda > Concurrent executions (ask for 1000) and continue."
else
  echo "  ✓ Lambda concurrency limit in $REGION: $LIMIT (shared with any other stacks in this account and region)"
fi
export BEDROCK_MODEL_ID=apac.amazon.nova-lite-v1:0
: "${VITE_CARTO_KEY:?Set a browser-safe CARTO key restricted to the demo domain}"
[[ "$REGION" == ap-southeast-2 ]] || { echo 'Set AWS_REGION=ap-southeast-2 for this release'; exit 1; }
echo "==> Installing and testing"
npm ci
npm test

echo "==> Bundling Lambda"
npm run build -w @alaav/api

echo "==> Deploying stack $STACK to $REGION"
OVERRIDES="StageName=prod DemoMode=true HoldTtlSeconds=600 BedrockModelId=${BEDROCK_MODEL_ID}"
if [[ -n "${ALERT_EMAIL:-}" ]]; then OVERRIDES="$OVERRIDES AlertEmail=${ALERT_EMAIL}"; fi
if [[ -n "${CARETAKER_EMAIL:-}" ]]; then OVERRIDES="$OVERRIDES CaretakerEmail=${CARETAKER_EMAIL}"; fi
if [[ -n "${BEDROCK_REGION:-}" ]]; then OVERRIDES="$OVERRIDES BedrockRegion=${BEDROCK_REGION}"; fi
sam_cmd deploy --template-file infra/template.yaml --stack-name "$STACK" --region "$REGION" \
  --resolve-s3 --s3-prefix alaav --capabilities CAPABILITY_IAM \
  --no-confirm-changeset --no-fail-on-empty-changeset \
  --parameter-overrides $OVERRIDES

out() { aws cloudformation describe-stacks --stack-name "$STACK" --region "$REGION" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
APP_URL=$(out AppUrl)
BUCKET=$(out WebBucketName)
DIST=$(out DistributionId)

echo "==> Building and uploading web app"
npm run build -w @alaav/web
aws s3 sync apps/web/dist "s3://$BUCKET" --delete --region "$REGION" \
  --cache-control "public,max-age=31536000,immutable" --exclude index.html
aws s3 cp apps/web/dist/index.html "s3://$BUCKET/index.html" --region "$REGION" --cache-control "no-cache"
aws cloudfront create-invalidation --distribution-id "$DIST" --paths "/index.html" "/" >/dev/null

if [[ "${RESET_DEMO:-0}" == 1 ]]; then
echo "==> Seeding demo data"
curl -fsS -X POST "$APP_URL/api/demo/reset" -H 'content-type: application/json' -d '{"scenario":"surge"}' && echo

fi
echo "==> Smoke test"
./scripts/smoke.sh "$APP_URL"

echo ""
echo "Done. Open: $APP_URL"
echo "Dashboard: $(out DashboardUrl)"
if [[ -n "${CARETAKER_EMAIL:-}" ]]; then echo "Confirm the SNS subscription email sent to $CARETAKER_EMAIL to receive caretaker notifications."; fi
if [[ -n "${ALERT_EMAIL:-}" ]]; then echo "Confirm the SNS subscription email sent to $ALERT_EMAIL to receive alarms."; fi
