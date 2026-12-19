#!/usr/bin/env bash
# One-command deploy: test → bundle Lambda → sam deploy → build web → upload to S3 → invalidate CloudFront → seed demo → smoke test.
# Run from anywhere in the repo, on macOS (bash 3.2 is fine) or Linux. The app runs on AWS; this machine only deploys it.
#
#   AWS_REGION=ap-southeast-2 ./scripts/deploy.sh
#   AWS_REGION=ap-southeast-2 ALERT_EMAIL=you@example.com CARETAKER_EMAIL=you+caretaker@example.com ./scripts/deploy.sh
#
# Region: AWS_REGION, else the active profile's region, else ap-southeast-2. Any region with Lambda, DynamoDB,
# Transcribe and Bedrock (Claude Haiku 4.5) works; ap-south-1 (Mumbai) is closest to Delhi.
# BEDROCK_MODEL_ID: unset = auto-pick (this region's geographic profile, then global.); "" = Bedrock off (rules only).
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
PROBE_REGION="${BEDROCK_REGION:-$REGION}"
# Pick the first Claude Haiku 4.5 inference profile that answers. A geographic profile keeps inference in that
# geography (au.: Sydney and Melbourne; in.: Mumbai and Hyderabad), which matters for reports about vulnerable people;
# global. is the fallback. This probe runs with YOUR credentials, which also completes the one-time model subscription
# for the account, so the Lambda role's first call doesn't fail on it.
case "$PROBE_REGION" in
  ap-south-1|ap-south-2) GEO_PREFIX="in." ;;
  ap-southeast-2|ap-southeast-4|ap-southeast-6) GEO_PREFIX="au." ;;
  ap-northeast-1|ap-northeast-3) GEO_PREFIX="jp." ;;
  us-*|ca-*) GEO_PREFIX="us." ;;
  eu-*) GEO_PREFIX="eu." ;;
  *) GEO_PREFIX="" ;;
esac
HAIKU="anthropic.claude-haiku-4-5-20251001-v1:0"
CANDIDATES="global.$HAIKU"
if [[ -n "$GEO_PREFIX" ]]; then CANDIDATES="$GEO_PREFIX$HAIKU $CANDIDATES"; fi
PROBE_ERR="$(mktemp "${TMPDIR:-/tmp}/alaav-bedrock.XXXXXX")"
probe() {
  aws bedrock-runtime converse --region "$PROBE_REGION" --model-id "$1" \
    --messages '[{"role":"user","content":[{"text":"Reply with OK"}]}]' --inference-config '{"maxTokens":5}' \
    >/dev/null 2>"$PROBE_ERR"
}
if [[ -z "${BEDROCK_MODEL_ID+x}" ]]; then
  BEDROCK_MODEL_ID=""
  for candidate in $CANDIDATES; do
    if probe "$candidate"; then BEDROCK_MODEL_ID="$candidate"; echo "  ✓ Bedrock $candidate answers in $PROBE_REGION"; break; fi
    echo "  ! $candidate failed in $PROBE_REGION: $(tail -1 "$PROBE_ERR")"
  done
  if [[ -z "$BEDROCK_MODEL_ID" ]]; then
    BEDROCK_MODEL_ID="${CANDIDATES%% *}"
    echo "    No profile answered. Deploying with $BEDROCK_MODEL_ID anyway: intake will use the rules parser and"
    echo "    show the reason until access works (see docs/DEPLOYMENT.md §0.6). Re-run deploy.sh after fixing it."
  fi
elif [[ -n "$BEDROCK_MODEL_ID" ]]; then
  if probe "$BEDROCK_MODEL_ID"; then echo "  ✓ Bedrock $BEDROCK_MODEL_ID answers in $PROBE_REGION"
  else echo "  ! Bedrock probe failed in $PROBE_REGION: $(tail -1 "$PROBE_ERR")"; fi
fi

rm -f "$PROBE_ERR"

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

echo "==> Seeding demo data"
curl -fsS -X POST "$APP_URL/api/demo/reset" -H 'content-type: application/json' -d '{"scenario":"surge"}' && echo

echo "==> Smoke test"
./scripts/smoke.sh "$APP_URL"

echo ""
echo "Done. Open: $APP_URL"
echo "Dashboard: $(out DashboardUrl)"
if [[ -n "${CARETAKER_EMAIL:-}" ]]; then echo "Confirm the SNS subscription email sent to $CARETAKER_EMAIL to receive caretaker notifications."; fi
if [[ -n "${ALERT_EMAIL:-}" ]]; then echo "Confirm the SNS subscription email sent to $ALERT_EMAIL to receive alarms."; fi
