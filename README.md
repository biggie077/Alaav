# Alaav: cold-night rescue dispatch

> *Alaav* (अलाव) is the street bonfire Delhi lights on winter nights. This is software for the people trying to get
> everyone indoors before it burns out.

**Winter Hacks 2026, Bharat Builds Tour × AWS Builder Center.** Theme: *make winter easier for someone.*

**Live demo:** `https://<your-cloudfront-domain>` (no login, illustrative data) · **Video:** `<YouTube link>` ·
**Design decisions:** [docs/DESIGN_DECISIONS.md](docs/DESIGN_DECISIONS.md)

![Dispatcher console: queue ranked by cold risk, map of people and shelters](docs/screenshots/1-queue-and-map.png)

## The problem

On cold-wave nights, outreach teams and helplines in Delhi find people sleeping rough and must move them into one of the
city's 197 permanent night shelters. At 1 AM the dispatcher is still phoning caretakers to ask "any beds?". Two
teams send people to the same last bed. Beds go first come first served instead of to whoever is in most danger, and phone
"reservations" never expire.

**User:** the night-shift dispatcher at a shelter control room or NGO helpline. **Secondary users:** field teams (they
report) and shelter caretakers (they update beds).

## What Alaav does

| | Feature | How |
|---|---|---|
| 1 | **Takes reports the way field teams send them:** typed, or a 30-second **voice note** in Hindi or Indian English | Browser recording → presigned S3 POST → **Amazon Transcribe** (automatic hi-IN/en-IN identification) → **Amazon Bedrock** (Claude Haiku 4.5) reads it, including negation that keyword rules miss ("nashe mein nahi hai"); a deterministic English/Hinglish/Devanagari parser is the fallback and second opinion, and disagreements are shown |
| 2 | **Ranks people by cold risk** and explains each score | Wind chill from live Open-Meteo weather + hours to sunrise + vulnerabilities; recalculated on every read |
| 3 | **Plans beds for everyone at once** | Min-cost flow: highest risk first, shortest rides for the most vulnerable, category, wheelchair and medical-desk constraints; compared live with first come |
| 4 | **Explains every decision** and **re-plans when a shelter closes** | "Why this bed?" is derived from the plan itself (never an LLM rationalisation); a what-if re-plan shows who moves and who loses a bed |
| 5 | **Holds beds safely** while many teams act | One conditional DynamoDB write per bed, idempotency keys, saga compensation, 10-minute expiring holds, EventBridge sweeper |
| 6 | **Tells the shelter someone is coming** | DynamoDB Streams → notifier Lambda → SNS email to the caretaker; a lease turns at-least-once stream delivery into one email per hold (after a crash, at worst one duplicate, never a lost alert), plus partial-batch retries and an SQS dead-letter queue |
| 7 | **Proves it on screen** | A "double-booking check" fires 50 simultaneous holds at a 5-bed shelter: exactly 5 win. Every answer shows the Lambda request id and region it came from |

### The demo night: a cold-wave surge

The default demo is a 23:30 cold-wave surge: **60 reports waiting (74 people), 32 free places**. A report is one person
or one family; a family takes one family room and is never split. Most of the early callers are cold but coping; the most
vulnerable are found later by patrols. Numbers below are at **23:30 IST on the built-in cold-night weather**
(6 °C, low 5 °C, wind 8 km/h), the same moment the screenshots show:

| | First come | Alaav |
|---|---|---|
| Critical people left on the street | **4 of 10** | **0 of 10** |
| High- or critical-risk people sheltered | 23 of 45 | 38 of 45 |
| Avg. van time for high-risk reports | 20.1 min (est.) | 12.4 min (est.) |
| Medical cases sent to a shelter with a medical desk | 0 | 6 |
| Total van minutes | 700.7 | 489.4 |

Both methods fill all 32 places and shelter 43 people; the difference is *who* gets them. Risk depends on the weather and on the hours left until
sunrise, so on the live site the numbers change through the night. Earlier in the evening there are more hours of cold
ahead, so more people are critical and the gap is larger. To reproduce these exact numbers locally, start the API with
`ALAAV_NOW=2026-12-16T23:30:00+05:30 npm run dev:api`.

An "ordinary night" preset (34 reports / 48 people, 43 free places) is one click away in Demo tools.

| Plan vs first come | Risk explained | Double-booking check |
|---|---|---|
| ![](docs/screenshots/3-plan-vs-first-come.png) | ![](docs/screenshots/2-risk-explained.png) | ![](docs/screenshots/4-double-booking-check.png) |

| Why this bed? | What if a shelter closes? | Field report intake |
|---|---|---|
| ![](docs/screenshots/7-why-this-bed.png) | ![](docs/screenshots/8-what-if-closure.png) | ![](docs/screenshots/5-field-report-intake.png) |

*Screenshots were taken in an offline sandbox with the clock pinned to 23:30 IST, so the basemap tiles are missing and the weather shows the offline default. The deployed app shows the CARTO dark basemap and live Open-Meteo weather.*

## Architecture

![Alaav architecture on AWS](docs/diagrams/architecture.png)

How a bed hold stays correct under races and crashes (conditional writes, saga compensation, sweeper, Streams notifier):

![Bed hold sequence](docs/diagrams/hold-sequence.png)

Diagram sources (Mermaid) are in [docs/diagrams/](docs/diagrams/); the min-cost-flow graph is in `mcf-graph.png`.
Details, data model, access patterns and failure handling: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### AWS services and why each one is there

| Service | Used for |
|---|---|
| **Lambda** (3 functions) | The API (router, optimiser, holds, voice), the expiry sweeper, and the Streams notifier. Pay-per-ms and scales out, so the race demo really runs in parallel. |
| **API Gateway HTTP API** | Public API, throttling (20 rps / 60 burst), JSON access logs |
| **DynamoDB** (3 tables, on-demand) + **Streams** | Per-item conditional writes are the concurrency primitive for bed holds; a GSI serves the queue; the Requests stream drives notifications (outbox pattern without an outbox table) |
| **Amazon Transcribe** | Batch transcription of field voice notes with automatic language identification (Hindi / Indian English) |
| **Amazon Bedrock** | Inference only: structured extraction from free text and transcripts with Claude Haiku 4.5, through the stack Region's geographic inference profile (`au.` in Sydney: inference stays in Sydney/Melbourne), with `global.` as the fallback |
| **S3** (2 buckets) | Private web hosting behind CloudFront (OAC); voice notes and transcripts with a 1-day lifecycle rule |
| **SNS** | Caretaker notifications (per-shelter `shelterId` message attribute for filter policies) and alarm emails |
| **SQS** | Dead-letter queue for notifications that fail three times, with an alarm |
| **EventBridge** | `rate(1 minute)` schedule for the sweeper, because DynamoDB TTL is too slow for correctness |
| **CloudFront** | HTTPS, India edges, same-origin `/api/*` routing (no hard-coded URLs, no CORS) |
| **CloudWatch** | Logs, Embedded Metric Format custom metrics, a dashboard (holds, rejects, contention, optimiser time, notifications, Transcribe) and alarms |
| **AWS Budgets** | $10/month cost guardrail |
| **IAM** | Least-privilege roles: table-scoped CRUD, bucket-scoped S3, Bedrock invoke limited to Haiku 4.5, SNS publish to one topic |
| **AWS SAM** | All of the above in one template: `infra/template.yaml` |

## The engineering centrepieces

**1. Risk-weighted allocation (min-cost flow).** `S → request (cap 1) → (shelter, category) (cap = free beds) → T`, plus an
"unserved" edge per request priced at 100,000 × (risk + 1). Trip cost = minutes × (1 + risk/50), with a medical-desk
penalty. It's solved with Successive Shortest Paths using Dijkstra with Johnson potentials and early exit:
O(R² S log V). **It's verified equal to exhaustive search on 200 random instances.** Full write-up:
[docs/ALGORITHMS.md](docs/ALGORITHMS.md).

| 200 shelters, 1,000 reports (surge) | First come | Alaav |
|---|---|---|
| People given a bed | 956 | 957 |
| Critical people left on the street | **26** | **0** |
| Avg. van time for high-risk people | 23.5 min | 21.8 min |
| Compute time (2 vCPU) | 21 ms | 1.5 s |

**2. Concurrency-safe bed holds.** A shelter's free counters *and* its active holds live on one DynamoDB item, so a
single `UpdateItem … ConditionExpression: available.c >= 1 AND attribute_not_exists(holds.h)` is the whole critical section.
The request record is updated with a compare-and-set; if that loses, the hold is released (saga compensation). The two
writes are deliberately not one `TransactWriteItems`: under a 50-dispatcher race every transaction on a shelter would
conflict with every other. Instead the sweeper is a reconciler that runs each minute and repairs whatever a crash left
half-done: ownerless holds are released after 60 s, a report stuck in `held` is reopened, and an interrupted check-in is
finished (a `confirmed` record on the shelter tells the two apart). Every repair is conditional, so it is safe to run twice.
Retries reuse the `Idempotency-Key`, which maps to the same `holdId`, so a retry can never take a second bed.

**3. Explainable decisions.** "Why this bed?" names the closer shelters that were passed over and who took their beds,
or the medical desk that justified a longer ride. It's computed from the plan, so it can't disagree with it. The "what if
a shelter closes?" re-plan diffs the new optimum against the old one: who moves, how many extra minutes, who loses a bed.

**4. Event-driven notifications.** DynamoDB Streams deliver at least once and Lambda retries whole batches, so the notifier
claims each hold with a conditional write before publishing (a redelivered record finds the claim and skips). A failed
publish releases its claim and is reported through `batchItemFailures`, so only that record is retried; after three failures
it goes to an SQS dead-letter queue with an alarm on it.

**5. Explainable risk.** Wind chill (Environment Canada formula) + exposure hours + vulnerability points, scaled by how cold
it is. The score is monotonic and clamped, every point comes with a stated reason, and it's described as a triage aid, not a
medical model.

**Why no custom ML training:** there's no labelled outcome data for cold exposure among rough sleepers in India, so training
would mean fitting invented labels. Bedrock is used for **inference only**. The SageMaker plan for when real data exists is
in ALGORITHMS.md §4.

## Run it locally (5 minutes, no AWS account needed)

```bash
nvm use            # Node 22 (see .nvmrc)
npm ci
npm run dev:api    # http://localhost:8787, in-memory store, demo night seeded, sweeper every 30 s
npm run dev:web    # http://localhost:5173 (proxies /api to the API)
```
Optional: `cp apps/api/.env.example apps/api/.env` and set `BEDROCK_MODEL_ID` plus AWS credentials to use Bedrock locally.

## Tests

```bash
npm test            # 132 unit/integration tests (core + API on in-memory AND DynamoDB emulator)
npm run test:e2e    # 9 Playwright browser tests (uses your installed Chrome and its fake microphone)
npm run typecheck
npm run bench       # optimiser vs first come at 50–1,000 reports
```
**141 automated tests, all passing on 19 Dec 2026, locally and on GitHub Actions.** See [docs/TESTING.md](docs/TESTING.md) for what each covers and what's not
yet tested.

## Deploy to AWS

Alaav runs fully serverless (no EC2): one SAM template creates every resource in one Region, and CloudFront provides the
HTTPS origin that browsers require before they allow microphone recording. This deployment uses **Sydney
(`ap-southeast-2`)**, where the AWS account's existing project lives; Mumbai (`ap-south-1`) is closer to Delhi and works
the same way. A laptop only runs the deploy (the scripts are set up for macOS on Apple Silicon with `aws login`); the app runs on AWS.

```bash
aws login                                          # or SSO / static keys
export AWS_REGION=ap-southeast-2
ALERT_EMAIL=you@example.com CARETAKER_EMAIL=you+caretaker@example.com ./scripts/deploy.sh
                                                   # test → bundle → sam deploy → upload web → seed → smoke test
./scripts/teardown.sh                              # remove the Alaav stack (and nothing else)
```
The step-by-step guide covers account prep, MFA, the budget, Bedrock access, IAM, environment variables, logs, cost and
teardown: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). The expected cost for the hackathon is about $1–5.

## API

26 routes, with zod-validated strict schemas, idempotency keys and a consistent error format. Full reference with real
example responses: [docs/API.md](docs/API.md).

## Repository layout

This folder is the repository root: `package.json`, `package-lock.json` and `.github/workflows/ci.yml` sit at the top.

```
.github/         CI: typecheck, 132 unit/integration tests, builds, cfn-lint, 9 Playwright tests on every push
packages/core/   risk model, min-cost flow, matcher, explanations + what-if, intake parser, synthetic data (+ tests, benchmark)
apps/api/        Lambda handlers (api, sweeper, notifier), router, DynamoDB + memory stores, voice, intake,
                 shelter CSV importer (+ tests against dynalite)
apps/web/        React + Vite dispatcher console (+ Playwright e2e)
infra/           AWS SAM template, samconfig
scripts/         deploy.sh, smoke.sh, teardown.sh
data/            illustrative Delhi shelter dataset
docs/            design decisions, architecture, algorithms, API, deployment, testing, diagrams, screenshots
```

## Cost and abuse guards (public demo, no login)
Judges must be able to use the app without an account, so the public routes are protected by limits rather than login:
- API Gateway throttling: 20 req/s steady, burst 60 (enough for the 50-request double-booking check).
- Hourly quotas shared by every Lambda (atomic DynamoDB counters): Bedrock 120/h (then the rules parser, with the reason
  shown), voice notes 20/h (then 429), caretaker emails 60/h. That bounds worst-case paid-AI spend at about $10/day even
  under a sustained attack.
- Voice uploads use a presigned **POST** that S3 itself limits to 2 MB and one content type, valid for 5 minutes; audio
  and transcripts are deleted after 1 day.
- Kill switch in seconds: `aws lambda put-function-concurrency --function-name <ApiFunction> --reserved-concurrent-executions 0`.
- Production would add Cognito for staff on all write routes.

## Security considerations
Private S3 with OAC; least-privilege IAM; no secrets anywhere (weather needs no key, Bedrock uses the role); strict input
validation and a 64 KB body cap; API throttling; demo-only endpoints can be switched off with `DemoMode=false`; direct holds
only on sandbox shelters; no personal identifiers collected; the audit log expires after 30 days.

## Known limitations
- **No authentication in demo mode,** so judges can try it. Production needs Cognito (or IAM Identity Center) on all write routes.
- **Shelter data is illustrative.** Names follow Delhi's "Rain Basera" convention at real neighbourhoods, but capacities and facilities are invented. `npm run import:shelters -w @alaav/api -- data/shelters.csv` loads a real list (DUSIB publishes shelter codes, names, capacities and purpose; coordinates must be added). `data/shelters.template.csv` has three verified rows to start from.
- **Voice notes and caretaker notifications are tested against stand-ins,** not live AWS, in this repo's automated suite. `scripts/smoke.sh` checks the Streams → SNS path and the 2 MB upload limit on the deployed stack; listen to a real voice note too (DEPLOYMENT.md §3).
- **The weather cache is per warm Lambda container** (15 minutes), not shared, so a cold container fetches again. At a few calls an hour that's fine; a shared cache in DynamoDB would be the next step.
- **Caretaker alerts are email,** because SMS to Indian numbers through SNS requires DLT registration with a telecom operator first.
- **The risk score is a heuristic** with hand-set weights. It hasn't been validated against outcomes.
- **Travel time is estimated** (haversine × 1.35 road factor at 22 km/h night speed), not routed, and the UI labels it "~N min (est.)". River crossings over the Yamuna make some east–west trips slower than the estimate.
- **Family capacity is counted in rooms** (one family per room, never split; a room has a maximum group size). Counting by beds would make allocation NP-hard (bin packing); rooms match how family shelters allocate space.
- **Race tests run on dynalite,** an in-process DynamoDB emulator with the same per-item write serialisation, not on DynamoDB itself. `scripts/smoke.sh` repeats the race on real DynamoDB after each deploy.
- **Polling every 5 s** rather than push updates. That's fine for a few dispatchers; WebSockets would be next.
- The optimiser takes about 1.5 s for 1,000 waiting reports. Larger cities would need incremental re-planning.

## Future work
NGO pilot → Cognito → nightly import of DUSIB's published shelter occupancy → Amazon Location Service route matrices → DLT-registered SMS to caretakers → van routing (VRP) →
calibrated risk model trained on SageMaker once outcome data exists → multi-city.

## AI coding tool disclosure
This project was designed and built with substantial help from **Claude (Anthropic)**, an AI assistant, for ideation,
architecture, code, tests and documentation. Every test result and benchmark number in this repository comes from actually
running the code; nothing was typed in by hand.

## Credits
Weather: [Open-Meteo](https://open-meteo.com) (CC BY 4.0). Map data © OpenStreetMap contributors, tiles © CARTO.
Mapping: Leaflet / react-leaflet. Wind chill: Environment Canada JAG-TI formula. Typeface: Hind (Indian Type Foundry).
Problem context: reporting by The Tribune, The Quint and IDR Online (links in `docs/DESIGN_DECISIONS.md`).

MIT licence.
