# shellcheck shell=bash
# Shared AWS setup for deploy.sh and teardown.sh. Sourced, not run. Works with macOS's bash 3.2 and BSD tools.
#
# Sets:
#   REGION   AWS_REGION, else AWS_DEFAULT_REGION, else the active profile's region, else ap-southeast-2 (Sydney).
#   STACK    STACK_NAME, else alaav-prod.
#   sam_cmd  runs the SAM CLI with working credentials (see below).
#
# `aws login` credentials last 15 minutes and are refreshed by the AWS CLI and current SDKs. AWS notes that some
# tools may not read them yet, and a deploy that creates a CloudFront distribution can outlast one credential. So
# when the active profile is an `aws login` profile, SAM is pointed at a temporary profile that asks the AWS CLI for
# fresh credentials whenever it needs them (credential_process, the bridge AWS documents for this case). Your
# ~/.aws/config is only read, never changed: the bridge profile lives in a temporary copy deleted on exit.

command -v aws >/dev/null || { echo "The AWS CLI v2 is required: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html"; exit 1; }
command -v sam >/dev/null || { echo "The AWS SAM CLI is required: https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html"; exit 1; }

REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-}}"
if [[ -z "$REGION" ]]; then REGION="$(aws configure get region 2>/dev/null || true)"; fi
REGION="${REGION:-ap-southeast-2}"
STACK="${STACK_NAME:-alaav-prod}"

AWS_PROFILE_IN_USE="${AWS_PROFILE:-default}"
CALLER_ARN="$(aws sts get-caller-identity --query Arn --output text 2>/dev/null || true)"
if [[ -z "$CALLER_ARN" ]]; then
  echo "AWS credentials are not working for profile '$AWS_PROFILE_IN_USE'. Run: aws login   (or aws sso login / aws configure)"
  exit 1
fi

LOGIN_SESSION=""
if [[ -z "${AWS_ACCESS_KEY_ID:-}" ]]; then
  LOGIN_SESSION="$(aws configure get login_session --profile "$AWS_PROFILE_IN_USE" 2>/dev/null || true)"
fi
if [[ -n "$LOGIN_SESSION" ]]; then
  ALAAV_BRIDGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/alaav-aws.XXXXXX")"
  trap 'rm -rf "$ALAAV_BRIDGE_DIR"' EXIT
  CONFIG_SRC="${AWS_CONFIG_FILE:-$HOME/.aws/config}"
  if [[ -f "$CONFIG_SRC" ]]; then cp "$CONFIG_SRC" "$ALAAV_BRIDGE_DIR/config"; else : > "$ALAAV_BRIDGE_DIR/config"; fi
  printf '\n[profile alaav-sam-bridge]\ncredential_process = aws configure export-credentials --profile %s --format process\nregion = %s\n' \
    "$AWS_PROFILE_IN_USE" "$REGION" >> "$ALAAV_BRIDGE_DIR/config"
  sam_cmd() { AWS_CONFIG_FILE="$ALAAV_BRIDGE_DIR/config" AWS_PROFILE=alaav-sam-bridge sam "$@"; }
  SAM_CREDENTIALS="aws login session, passed to SAM through the AWS CLI (refreshed automatically)"
else
  sam_cmd() { sam "$@"; }
  SAM_CREDENTIALS="profile '$AWS_PROFILE_IN_USE'"
fi

echo "==> AWS: $CALLER_ARN"
echo "    region $REGION, stack $STACK, SAM credentials: $SAM_CREDENTIALS"
