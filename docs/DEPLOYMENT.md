# Deployment guide (AWS; this deployment: ap-southeast-2 Sydney)

You should be able to follow this top to bottom without guessing. Everything is created by one SAM stack and removed by one
command. Allow about 25 minutes the first time; CloudFront takes 5–10 minutes to create.

**Where things run.** Your laptop only *deploys*: it runs the tests, bundles the code and calls the AWS CLI and SAM CLI.
The app itself runs entirely on AWS-managed services (Lambda, API Gateway, DynamoDB, S3, CloudFront, Bedrock, Transcribe,
SNS, SQS, EventBridge); nothing is hosted on the laptop and there is no EC2. AWS CloudShell is not needed.

**Region.** The scripts work in any Region that has Lambda, DynamoDB, the HTTP API, Transcribe (Hindi, batch) and
Claude Haiku 4.5 on Bedrock. Mumbai (`ap-south-1`) is the closest to Delhi. This deployment uses **Sydney
(`ap-southeast-2`)** because the AWS account's existing project lives there; it changes latency, not behaviour (see §0.5).

## 0. Account preparation (do this first, today)

1. **Sign in as root once,** turn on **MFA** for root (IAM → Security credentials → Assign MFA, using an authenticator app), then stop using root.
2. **Create an admin identity for yourself.** Either use IAM Identity Center (recommended: a user with the `AdministratorAccess` permission set, then `aws configure sso`) or create an IAM user with `AdministratorAccess`, MFA and an access key for the CLI. Never commit keys; `~/.aws/credentials` is outside the repo.
3. **Check your credits:** Billing → Credits. The event page mentions up to $200 for new accounts; confirm what *your* account actually has.
4. **Set a budget alert before deploying anything:**
   ```bash
   aws budgets create-budget --account-id $(aws sts get-caller-identity --query Account --output text) \
     --budget '{"BudgetName":"alaav-guardrail","BudgetLimit":{"Amount":"10","Unit":"USD"},"TimeUnit":"MONTHLY","BudgetType":"COST"}' \
     --notifications-with-subscribers '[{"Notification":{"NotificationType":"ACTUAL","ComparisonOperator":"GREATER_THAN","Threshold":50,"ThresholdType":"PERCENTAGE"},"Subscribers":[{"SubscriptionType":"EMAIL","Address":"you@example.com"}]}]'
   ```
   The stack also creates its own budget if you pass `ALERT_EMAIL`.
5. **Pick the region.** `ap-southeast-2` (Sydney) for this deployment; `ap-south-1` (Mumbai) if your account allows it.
   What Sydney changes: the static app still comes from CloudFront's edge locations (the distribution uses
   `PriceClass_200`, which includes India), but every API call travels from Delhi to Sydney and back, so expect a slower
   API than from Mumbai. Measure it after deploying (the console's footer shows how long the last API call took) rather than
   assuming a number. Field reports are processed in Australia: with the `au.` profile below, Bedrock inference stays in Sydney or
   Melbourne. What doesn't change: the data, the risk model and the weather, which is still fetched for Delhi.
6. **Bedrock model access (do this first; it can need a support ticket):** open the Bedrock console in your Region → Model catalog → Anthropic Claude Haiku 4.5. If AWS asks for Anthropic's one-time use-case form, submit it. Claude Haiku 4.5 is called through an **inference profile**, not a bare model id. `deploy.sh` tries the
   geographic profile for your Region first, because it keeps inference in that geography (sensible for reports about
   vulnerable people): `au.anthropic.claude-haiku-4-5-20251001-v1:0` in Sydney (inference in Sydney or Melbourne),
   `in.anthropic.claude-haiku-4-5-20251001-v1:0` in Mumbai. It falls back to `global.anthropic.claude-haiku-4-5-20251001-v1:0`.
   If your account restricts Regions (for example with an organization policy), the `au.` profile can be denied when it
   routes to Melbourne, and `global.` more so; the probe tells you which one answers. Anthropic models are
   offered through AWS Marketplace: the first call from an admin identity completes the account's subscription, which
   `deploy.sh`'s probe does for you, so the Lambda role's first call doesn't fail on it. Bedrock charges, including for
   Marketplace models, appear in Cost Explorer and count toward the budget. If access isn't ready in time, deploy with `BEDROCK_MODEL_ID=""`; the app falls back to the rules parser and everything else works.
   Test it from the CLI right away:
   ```bash
   aws bedrock-runtime converse --region ap-southeast-2 --model-id au.anthropic.claude-haiku-4-5-20251001-v1:0 \
     --messages '[{"role":"user","content":[{"text":"Reply with OK"}]}]' --inference-config '{"maxTokens":5}'
   ```
   If this fails with an access or quota error (some new accounts start with a Bedrock quota of 0), open Service Quotas →
   Amazon Bedrock for the model, or an AWS Support case. Meanwhile you can call Bedrock from another Region without moving
   the stack: `BEDROCK_REGION=us-east-1 ./scripts/deploy.sh`. `deploy.sh` runs this same probe and warns you.
6b. **Lambda concurrency:** `aws lambda get-account-settings --query AccountLimit.ConcurrentExecutions`. Some new accounts
   are limited to 10 concurrent executions; then the 50-request double-booking check gets throttled (the invariant still holds,
   but you'll see "failed in transit"). Request 1,000 in Service Quotas → AWS Lambda → Concurrent executions today; it's
   usually approved within hours. `deploy.sh` warns if the limit is below 100.
7. **Amazon Transcribe** needs no setup; batch jobs with Hindi (`hi-IN`) and automatic language identification work in
   both Sydney and Mumbai. Use Chrome or Edge for recording (Safari records MP4, which also works).
8. **Tools:** Node.js 22, npm, AWS CLI v2 (`aws --version`), AWS SAM CLI (`sam --version`), git, curl and python3
   (`smoke.sh` uses it; macOS has it once the Xcode command-line tools are installed).
9. **AWS Builder Center:** finish student verification for every team member. Builder Center and your AWS account are separate things.

## 1. Deploy everything

### From a Mac (Apple Silicon) with `aws login`
This is how this project is deployed. Run it in Terminal from the repository root (the folder with `package.json`):
```bash
aws login                                # browser sign-in; skip if `aws sts get-caller-identity` already works
aws sts get-caller-identity              # shows the account and role you will deploy with
export AWS_REGION=ap-southeast-2         # Sydney; also set AWS_PROFILE=<name> if you logged in to a named profile
ALERT_EMAIL=you@example.com CARETAKER_EMAIL=you+caretaker@example.com ./scripts/deploy.sh
```
What to expect, and why it works on a Mac:
- The first lines print the identity, Region and stack the script will use. Stop with Ctrl-C if any of them is wrong.
- **`aws login` credentials last 15 minutes and are refreshed by the AWS CLI.** AWS notes that some tools may not read
  them yet, and creating CloudFront takes longer than 15 minutes' worth of one credential. So when your profile is an
  `aws login` profile, the scripts hand SAM a temporary profile that asks the AWS CLI for fresh credentials whenever
  it needs them (`credential_process = aws configure export-credentials …`, the bridge AWS documents for this). Your
  `~/.aws/config` is never modified; the temporary copy is deleted when the script ends. If a deploy still stops with
  `ExpiredToken`, the stack keeps deploying on AWS. Wait until
  `aws cloudformation describe-stacks --stack-name alaav-prod --query "Stacks[0].StackStatus"` says `…_COMPLETE`, run
  `aws login` again, then re-run `deploy.sh` to finish the upload and the smoke test.
- The scripts use only features of macOS's built-in bash 3.2 and BSD tools, and pass ShellCheck. The Lambda bundle is
  plain JavaScript and the functions run on `arm64` (Graviton), so building on Apple Silicon needs no Docker or
  cross-compilation. `package-lock.json` includes the macOS arm64 builds of esbuild and Rollup.
- Without Bedrock access yet: `BEDROCK_MODEL_ID="" ./scripts/deploy.sh` deploys with the rules parser only.

### On Linux, CI, or with static keys or SSO
```bash
git clone https://github.com/<you>/<repo> && cd <repo>    # the repo root holds package.json
export AWS_REGION=ap-southeast-2         # or ap-south-1; and AWS_PROFILE=<your profile> if you use SSO
ALERT_EMAIL=you@example.com CARETAKER_EMAIL=you+caretaker@example.com ./scripts/deploy.sh
```
`CARETAKER_EMAIL` stands in for the shelter caretakers in the demo: it receives every "bed held" email. Gmail-style
`+caretaker` addresses arrive in your normal inbox. **Confirm the SNS subscription email** or nothing will be delivered.
`scripts/deploy.sh` does the following, in order:
1. `npm ci` and `npm test` (it stops if any test fails).
2. Bundles the Lambda (`apps/api/build.mjs` → `apps/api/dist/lambda.mjs`, ESM, about 1 MB).
3. `sam deploy` of `infra/template.yaml` (stack `alaav-prod`, `--resolve-s3` creates the artifacts bucket).
4. Builds the web app and syncs it to the private S3 bucket. Hashed assets are cached for a year; `index.html` is `no-cache`.
5. Invalidates CloudFront `/index.html`.
6. Seeds the demo night with `POST /api/demo/reset`.
7. Runs `scripts/smoke.sh` against the live URL: a real 40-request race on DynamoDB, one real hold that must reach the
   caretaker through Streams → notifier → SNS (you get **one** email; the test report is cancelled afterwards), and a 2.1 MB
   upload that S3 must reject. Add `SMOKE_EXPIRY=1` to also wait out a hold (about 12 minutes) and check the sweeper.

The URL is printed at the end (`AppUrl`, `https://dxxxxxxxx.cloudfront.net`). **Open it in a private window** to check that
it needs no login.

If you passed `ALERT_EMAIL`, confirm the SNS subscription email.

### Manual equivalent (if you prefer to see each step)
```bash
npm ci && npm test
npm run build -w @alaav/api
sam deploy --template-file infra/template.yaml --stack-name alaav-prod --region ap-southeast-2 \
  --resolve-s3 --capabilities CAPABILITY_IAM \
  --parameter-overrides StageName=prod DemoMode=true BedrockModelId=au.anthropic.claude-haiku-4-5-20251001-v1:0
aws cloudformation describe-stacks --stack-name alaav-prod --query "Stacks[0].Outputs" --output table
npm run build -w @alaav/web
aws s3 sync apps/web/dist s3://<WebBucketName> --delete
aws cloudfront create-invalidation --distribution-id <DistributionId> --paths "/*"
curl -X POST https://<AppUrl>/api/demo/reset
./scripts/smoke.sh https://<AppUrl>
```

## 2. What gets created

| Resource | Purpose | Configuration |
|---|---|---|
| `ApiFunction` (Lambda) | All HTTP routes | Node 22, arm64, 512 MB, 15 s, X-Ray tracing, 14-day logs |
| `SweeperFunction` (Lambda) | Reconciler: returns expired beds, releases orphan holds, reopens or finishes stuck reports | EventBridge `rate(1 minute)`, 50 s timeout |
| `HttpApi` (API Gateway v2) | Public API | `/{proxy+}`, throttle 20 rps / burst 60, CORS, JSON access logs |
| `SheltersTable`, `RequestsTable` (+GSI `byStatus`), `EventsTable` (TTL) | Data | On-demand, SSE |
| `WebBucket` + `WebOAC` + `WebDistribution` | Hosting | Private S3, OAC, HTTPS redirect, SPA fallback, `/api/*` → HTTP API with caching disabled |
| `VoiceBucket` | Voice notes + transcripts | Private, SSE, CORS for browser POST (the presigned POST policy caps size at 2 MB), lifecycle delete after 1 day |
| `NotifierFunction` (Lambda) | DynamoDB Streams consumer → SNS | Filter `open → held` server-side, batch 10, partial-batch retries, bisect on error, 3 retries → `NotifierDLQ` |
| `CaretakerTopic` (SNS) + `CaretakerDemoSubscription` | Caretaker notifications | Encrypted (aws/sns key); `shelterId` message attribute for per-caretaker filter policies |
| `NotifierDLQ` (SQS) + `NotifierDLQAlarm` | Failed notifications | 14-day retention, alarm when ≥ 1 message |
| `Dashboard` | CloudWatch dashboard `alaav-prod` | holds, rejects, optimiser time, Lambda, DynamoDB conditional-check failures, Bedrock |
| `ApiErrorsAlarm`, `SweeperErrorsAlarm`, `SweepErrorsAlarm` (+ SNS) | Alerts: API 5xx, sweeper crashes, and repairs that keep failing inside a sweep | Email if `AlertEmail` is set |
| `MonthlyBudget` | Cost guardrail | $10/month, emails at 50% actual and 100% forecast |

**IAM (least privilege):** each function gets DynamoDB access scoped to the tables it uses. The API function also gets
`bedrock:InvokeModel` limited to Claude Haiku 4.5, S3 CRUD on the voice bucket only, and `transcribe:StartTranscriptionJob` /
`GetTranscriptionJob` (Transcribe has no resource-level permissions for these, so `Resource: *`). The notifier can publish
to the caretaker topic only and send to its own DLQ. No `*:*` anywhere.

**Environment variables** (set by the template; see `apps/api/.env.example` for local use):

| Variable | Meaning |
|---|---|
| `SHELTERS_TABLE`, `REQUESTS_TABLE`, `EVENTS_TABLE` | Table names (if absent → in-memory store) |
| `HOLD_TTL_SECONDS` | Hold lifetime, default 600 |
| `BEDROCK_MODEL_ID` | Inference profile id; empty = rules parser only |
| `BEDROCK_REGION` | Defaults to the stack region |
| `DEMO_MODE` | `true` enables `/demo/*` endpoints |
| `VOICE_BUCKET` | Voice-note bucket; unset = voice routes answer 501 |
| `CARETAKER_TOPIC_ARN` | SNS topic for the notifier |
| `BEDROCK_HOURLY_LIMIT` / `VOICE_HOURLY_LIMIT` / `NOTIFY_HOURLY_LIMIT` | Cost guards: 120 / 20 / 60 per hour across all users (template parameters) |
| `ALAAV_NOW` | **Local only.** Pins the clock (e.g. `2026-12-16T23:30:00+05:30`) for reproducible screenshots and numbers. Never set on AWS. |
| `WEATHER_LAT`, `WEATHER_LNG` | Defaults to New Delhi |

**CORS:** the browser app is same-origin (CloudFront `/api/*`), so no CORS is needed. The HTTP API also allows `*` for direct
calls such as Postman or curl; restrict `AllowOrigins` to your CloudFront domain for production. The voice bucket allows
`*` too: what protects it is the presigned POST policy (one key, one content type, ≤ 2 MB, 5 minutes). Naming the
CloudFront domain there would make the template circular, so for production set it after the first deploy.

**Custom domain (optional):** request an ACM certificate in **us-east-1** for `alaav.example.in`, add it as an alias on
the distribution, and point a Route 53 or registrar CNAME at the CloudFront domain. You don't need this for the hackathon.

## 3. Verify, observe and debug

```bash
./scripts/smoke.sh https://<AppUrl>                                # health, plan, Streams→SNS, upload limit, live race
SMOKE_EXPIRY=1 ./scripts/smoke.sh https://<AppUrl>                 # + hold expiry and sweeper (~12 min)
sam logs --stack-name alaav-prod --name ApiFunction --tail         # live logs
aws logs tail /aws/lambda/alaav-prod-sweeper --since 10m           # sweeper runs every minute
aws dynamodb get-item --table-name <SheltersTableName> --key '{"shelterId":{"S":"DL001"}}'   # see holds on the item
```
CloudWatch → Dashboards → `alaav-prod` shows custom metrics written as Embedded Metric Format log lines (no extra API calls):
`HoldPlaced`, `HoldRejected{Reason}`, `HoldCompensated`, `HoldsReclaimed`, `OrphanHoldsReleased`, `RequestsReopened`,
`CheckinsCompleted`, `SweepErrors`, `AllocationComputeMs`, `BedrockIntakeLatency`, `BedrockIntakeFallback`. After running the race demo, the *DynamoDB conditional check failures* widget shows the rejected
writes; that's the concurrency control working, on camera.

Health check: `GET /api/health` → `{"ok":true,"features":{"voice":true,"bedrock":true,"demo":true}}`.

**Check the two features that can't be tested offline:**
1. *Voice:* open the app → New report → Record voice note → say *"Ek buzurg aadmi Kashmere Gate ke paas, kambal nahi hai"* →
   Stop and send. The transcript and "Transcribed by Amazon Transcribe (Hindi) in N s" should appear within about 10–30 s.
   Debug with `aws transcribe list-transcription-jobs --max-results 5` and `aws logs tail /aws/lambda/alaav-prod-api`.
2. *Caretaker email:* `smoke.sh` already checks that the notifier published. Confirm the inbox has exactly **one**
   "Alaav: bed held at …" email for the smoke-test hold (the lease stops duplicates), and the activity feed shows
   "Shelter caretaker notified". Debug with `aws logs tail /aws/lambda/alaav-prod-notifier` and the `NotifierDLQ` depth.

**SMS instead of email:** SNS can send SMS, but delivery to Indian numbers needs a DLT-registered entity and template with
an Indian telecom operator, and new accounts start in the SMS sandbox (verified numbers only). For the hackathon, email
shows the same pipeline.

## 4. Cost estimate (hackathon usage)

These are approximate list prices. Check them in the AWS Pricing Calculator for your Region (prices in Sydney and Mumbai differ) before relying on them.

| Item | Usage for 4 days of dev + judging | Approximate cost |
|---|---|---|
| Lambda (API) | ~50k invocations × ~100 ms × 512 MB | within free tier (400k GB-s/month) |
| Lambda (sweeper) | 1,440 runs/day × ~150 ms | within free tier |
| HTTP API | ~50k requests | ~$0.05 |
| DynamoDB on-demand | ~200k writes and reads | < $0.50 |
| CloudFront + S3 | < 5 GB transfer | free tier (1 TB/month CloudFront) |
| CloudWatch logs and dashboard | < 1 GB logs, 1 dashboard | ~$0–3 (3 dashboards free) |
| Bedrock Haiku 4.5 | ~1,000 parses × ~600 tokens | < $1 |
| Transcribe (batch) | ~100 voice notes × 20 s | ≈ $1 (about $0.024 per minute, 15 s minimum per job) |
| SNS email + SQS + Streams | a few hundred messages | ≈ $0 (free tier) |
| **Total** | | **≈ $1–5**, well inside the credits |

Nothing runs all the time. The only scheduled item is the sweeper (about 43k tiny invocations a month); the stream
consumer only runs when holds happen. To stop even that
after judging, set the rule to disabled or tear the stack down.

## 4b. If something is being abused: kill switch
```bash
FN=$(aws cloudformation describe-stack-resources --stack-name alaav-prod --logical-resource-id ApiFunction --query 'StackResources[0].PhysicalResourceId' --output text)
aws lambda put-function-concurrency --function-name "$FN" --reserved-concurrent-executions 0   # every API call now gets throttled
aws lambda delete-function-concurrency --function-name "$FN"                                   # undo
```
Worst case without the kill switch, with the default guards (20 req/s throttle, Bedrock 120/h, voice 20/h, email 60/h)
saturated around the clock, is roughly $10–15/day. The budget emails you long before the credits are at risk.

## 5. Teardown

```bash
AWS_REGION=ap-southeast-2 ./scripts/teardown.sh   # empties the web and voice buckets, then sam delete
```
It deletes only the Alaav stack. It leaves the `aws-sam-cli-managed-default` artifacts stack alone, because other projects
in the same account and Region (for example one already deployed with SAM) may use it. Delete the guardrail budget if you
created one and no longer need it.

## 6. Practice before you touch the real stack (optional, 30 min)

Deploy an unrelated hello-world app to learn the workflow:
`sam init --runtime nodejs22.x --name practice-hello --app-template hello-world`, then `cd practice-hello && sam build && sam deploy --guided`,
call the URL, then `sam logs --tail`, then `sam delete`. This exercises credentials, the artifacts bucket and IAM capabilities.
