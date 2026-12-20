# Sydney release

The target is alaav-prod in ap-southeast-2. This source package does not certify what is currently running. Review the diff against the latest working repository before deploying. Keep the existing Git history.

Use Bash (WSL or Git Bash on Windows), Node 22, npm, AWS CLI v2, SAM CLI, Python 3 and curl. Authenticate with your approved AWS profile. Verify the account privately. Keep existing caretaker and alert email settings. Use only fictional reports.

1. Set AWS_REGION=ap-southeast-2 and export VITE_CARTO_KEY with your browser-safe, domain-restricted CARTO key. Vite embeds it in public assets. Do not commit credentials. Re-export existing CARETAKER_EMAIL and ALERT_EMAIL if configured.
2. Check the Lambda role and organization allow the APAC Nova Lite profile and its model destinations. A local CLI text probe alone cannot validate Lambda permissions or tool output.
3. Run `npm ci`, `npm run typecheck`, `npm test`, `npm run compare`, `npm run test:e2e`, and `sam validate --lint --template-file infra/template.yaml --region ap-southeast-2`.
4. Review scripts/deploy.sh before execution. It deploys without a confirmation prompt, syncs static assets with deletion, invalidates CloudFront and runs the smoke test. For an existing populated demo run `bash scripts/deploy.sh`. Only on an empty or disposable demo use `RESET_DEMO=1 bash scripts/deploy.sh`. Reset deletes shared reports and shelter state.
5. The smoke test creates a report, triggers a caretaker email, consumes upload quota and runs 40 sandbox holds. It requires the Nova model ID and 5 successes, 35 conflicts, zero other results, 5 hold records and zero free beds. Check for leftover test data if interrupted. Verify the actual inbox separately.
6. After invalidation completes, open the site signed out. Inspect tiles at multiple zoom levels. Record a fictional note in Chrome and verify language, timing, transcript, flags and model. Check the fallback warning and manual correction. Never publish signed form fields, private notes or email addresses.

For a separate expiry check run `SMOKE_EXPIRY=1 bash scripts/smoke.sh https://d3pcplk2fhq08z.cloudfront.net`. This repeats the side effects above. Review CloudWatch and DLQ health. Budget alerts do not cap spend. Teardown deletes resources and data, so preserve the demo through judging.
