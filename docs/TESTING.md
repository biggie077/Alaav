# Testing

Local tests use memory and dynalite. Browser tests use a fake microphone and mocked cloud calls. AWS verification is separate.

| Suite | Command | What it covers | Result |
|---|---|---|---|
| Core algorithms | `npm test -w @alaav/core` | min-cost flow vs brute force (300 random), allocation vs exhaustive search (200 random), optimal ≥ greedy (100), surge behaviour, category/wheelchair constraints, **families: one room each, never split, only where the group fits**, risk monotonicity, wind-chill reference values, "why this bed", what-if closure, English/Hinglish/Devanagari parsing, hostile input, **reports vs people counted separately** | **34 / 34 passed** |
| Store contract | `npm test -w @alaav/api` (store.contract) | 11 tests × **MemoryStore and DynamoStore on dynalite**: 100-way race on 7 beds, concurrent idempotent retries, expiry reclaimed exactly once, lazy reclamation, confirm vs sweeper race, double release, optimistic-concurrency adjust, request CAS, GSI by status, audit order, **audit night doesn't split at midnight** | **22 / 22 passed** |
| HTTP API | `npm test -w @alaav/api` (api.test) | 18 scenarios × both stores + weather + Lambda adapter (**including reservation replay conflicts, family room sizes, individual group sizes and Lambda headers**) + pinned demo clock + the test-only offline-weather switch | **41 / 41 passed** |
| Notifier, leases, quotas | `npm test -w @alaav/api` (notifier.test) | On both stores: one email per hold on redelivery, other transitions ignored, failed publish retried alone, **crash after taking the lease but before sending still sends**, **hourly email cap**, **atomic quota under 25-way concurrency**, **one lease among 10 concurrent workers**; message wording | **15 / 15 passed** |
| Voice + Bedrock intake | `npm test -w @alaav/api` (voice.test) | 501 when disabled; presigned **POST** (2 MB cap) → transcribe (idempotent) → done; failed and empty transcripts; **voice hourly cap → 429**; bad ids/types; **the negation sentence keyword rules misread is read correctly by Bedrock (stubbed) and the disagreement is reported**; junk model output and an exhausted Bedrock budget fall back with a reason | **9 / 9 passed** |
| Self-healing sweeper | `npm test -w @alaav/api` (sweeper.test) | 6 tests × both stores, each on a fresh store: **orphan hold released after 60 s (not 10 min)**, healthy holds untouched, **bed returned but the reopen failed → healed next sweep, bed counted once**, **check-in recorded but request write lost → finished as sheltered**, a throttled shelter doesn't stop the sweep, check-in records pruned after 48 h. Failures are injected with a store proxy that throws `ThrottlingException` | **12 / 12 passed** |
| Shelter import | `npm test -w @alaav/api` (shelterCsv.test) | RFC 4180 quoting, valid rows, line-level errors, missing columns, shipped template | **5 / 5 passed** |
| End to end (browser) | `npm run test:e2e` | Chromium against the local API: risk-sorted queue, report → parse → pin → hold → arrive, surge plan hero → why this bed → what-if → hold after closure, **"new report since this plan" banner → plan again**, ordinary night, 50-request double-booking check, mobile, API failure banner, voice note with Chrome's fake microphone (AWS stubbed) | **9 / 9 passed** |
| Types | `npm run typecheck` | `strict`, `noUncheckedIndexedAccess`, across core, api and web | clean |
| Infrastructure | `cfn-lint infra/template.yaml` | SAM template incl. transform | clean |
| Live AWS smoke | `./scripts/smoke.sh <AppUrl>` | Health + features, **Bedrock really answering**, live weather, plan, one real hold → **DynamoDB Stream → notifier → SNS** (waits for `CARETAKER_NOTIFIED` in the audit log, then cancels the test report), **a 2.1 MB voice upload rejected by S3** (`EntityTooLarge`), **40 parallel HTTPS holds on a 5-bed DynamoDB item**; with `SMOKE_EXPIRY=1`, waits for the hold to expire and checks the sweeper returned the bed and reopened the report | **Not run on AWS** (no credentials here). Run locally against the dev server on 18 Dec: passed, including the expiry check with a 60 s hold; the notifier and S3 steps skip locally, and the upload request's form encoding was checked against a stub |

**Total automated tests: 147 (34 core + 104 API + 9 browser scenarios).**

The same suite runs on GitHub Actions on every push and pull request (`.github/workflows/ci.yml`): `npm ci`, typecheck,
unit and integration tests, both builds, `cfn-lint`, a shell syntax check, then the Playwright tests against system Chrome.
On failure the workflow uploads the Playwright HTML report and traces.

The Playwright run pins the clock (`ALAAV_NOW`) and the weather (`WEATHER_OFFLINE=true`, the labelled cold-night fallback),
because the risk scores it asserts on depend on both. Without that, the result depended on whether the machine could reach
Open-Meteo: on GitHub, live Delhi morning weather (about 14 °C) made a report that is critical on a cold night score only
"high", and the "plan again … including critical" test failed. Live weather itself is covered by the API tests
(`parseOpenMeteo`, retry, stale cache, fallback) and by `smoke.sh` on AWS.

## Failure and recovery cases covered
* Weather API down → retry → cache → labelled fallback; UI shows "weather offline".
* API unreachable from the browser → non-blocking alert banner; polling keeps retrying.
* Duplicate requests → idempotency keys on reports, holds, plan commits and Transcribe jobs.
* Duplicate stream records → notification claims; partial-batch failure → only the failed record retried, then DLQ.
* Race conditions → 100-way race, two-dispatcher race, same request at two shelters, confirm vs sweeper, concurrent sweepers.
* Partial failure between two writes → saga compensation, orphan release after 60 s, and a reconciling sweeper that finishes half-done reclaims and check-ins.
* Voice failures → microphone blocked, recording too short, upload error, Transcribe FAILED, no speech, 2-minute timeout: each has its own message.
* Empty states → queue tabs, activity feed, plans with no requests.
* Invariant `available + holds ≤ capacity` asserted after every concurrent scenario.

## Not tested (honest gaps)
* **Real DynamoDB.** dynalite serialises writes per item like DynamoDB and runs the same conditional expressions, but it is an emulator: it doesn't model latency, throttling or Streams. That's why `smoke.sh` repeats the race against the deployed table. (The race uses single-item conditional `UpdateItem`, not `TransactWriteItems`, so `TransactionConflict` can't occur.)
* The deployed AWS stack, including real Transcribe, SNS delivery and DynamoDB Streams wiring. `smoke.sh` plus the two manual checks in DEPLOYMENT.md cover these after deploying.
* Bedrock and Transcribe accuracy on real field audio and messages. After deploying, try 10 real-style notes and record the results honestly.
* Load beyond the 100-way race (suggested: `npx artillery quick -c 50 -n 20 <AppUrl>/api/requests`).
