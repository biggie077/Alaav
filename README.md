# Alaav · Delhi cold-night dispatch

[Open the shared demo](https://d3pcplk2fhq08z.cloudfront.net/) · [Architecture](docs/ARCHITECTURE.md) · [Algorithms](docs/ALGORITHMS.md) · [Verification](docs/TESTING.md)

A night dispatcher has 60 reports about 74 people and just 32 allocation slots. Who gets a place, and how can two teams avoid promising the same last bed?

Alaav ranks reports using weather and reported vulnerabilities. It proposes compatible placements, explains the tradeoffs and lets a dispatcher reserve a place. **Use fictional details only.** This is a shared demonstration with illustrative capacity, not a rescue service.

## What changes with the same 32 slots?

Run `npm run compare` after installation. The simulated Delhi night is fixed at 23:30 IST with a 5°C forecast low and 8 km/h wind. The website uses changing weather, so its numbers can differ.

| Method | People placed | Critical outside | High or critical outside | Medical cases at a medical desk | Estimated trip minutes |
|---|---:|---:|---:|---:|---:|
| First come, nearest | 43 | 4 | 22 | 0 | 700.7 |
| Risk first, nearest | 43 | 0 | 7 | 2 | 602.9 |
| Alaav min-cost flow | 43 | 0 | 7 | 6 | 489.4 |

Risk sorting alone closes the critical coverage gap here. Global planning with a medical-desk preference also cuts 113.5 estimated trip minutes compared with risk-first nearest placement. This is a single synthetic scenario. Times are distance estimates, and the score is an unvalidated triage aid.

![Offline cold-wave simulation with comparison panel and assignment lines](docs/screenshots/3-plan-vs-first-come.png)

*Offline fixture. The map tiles are absent in this historical screenshot.*

[Local test results](docs/LOCAL-RESULTS.txt) · [Submission write-up](docs/SUBMISSION.md)

## Try it

1. Select an open report to inspect its score. Use **Plan beds** to compare assignments and try a shelter closure.
2. Open **New report** and try a fictional Hindi, English or Hinglish message. Review the extracted flags before saving. The rules parser provides a fallback and a second opinion.
3. Under **Demo tools**, use the isolated double-booking check. With 50 distinct attempts on five beds, expect five successes, 45 conflicts and zero free beds. This tests inventory contention separately from the dispatch saga.

## Engineering decisions

- **Planning.** Each report sends one unit of flow to a compatible shelter category or an unserved edge. One family uses one suitable room. The objective combines unserved report risk, weighted travel and a soft medical-desk penalty. It does not maximize headcount.
- **Holds.** A DynamoDB conditional update reserves inventory. A conditional request update follows, with compensation on conflict. EventBridge schedules reconciliation. Active retries must match the original report and shelter.
- **Notifications.** A DynamoDB stream triggers Lambda and SNS. Leases reduce duplicates. Retries can repeat a publish, quotas can suppress alerts and exhausted retries go to SQS. SNS acceptance does not prove inbox delivery.
- **AWS target.** CloudFront serves private S3 assets and routes API requests to API Gateway and Lambda in Sydney. Amazon Transcribe selects Hindi or Indian English for voice notes. Bedrock uses the APAC Nova Lite profile, which may route inference outside Sydney.

## Run locally

Use Node 22. From this directory run `npm ci`, then `npm run dev:api` and `npm run dev:web` in separate terminals. Open http://localhost:5173. Local mode uses memory and rules unless cloud services are configured. For map tiles set VITE_CARTO_KEY in apps/web/.env.local using a browser-safe key.

Run `npm test`, `npm run typecheck`, `npm run compare`, and `npm run test:e2e` (Chrome required). See [deployment](docs/DEPLOYMENT.md), [API](docs/API.md) and [design decisions](docs/DESIGN_DECISIONS.md).

## Limits and credits

Shared writes and resets are unauthenticated. Never enter real personal data. Staff authentication, access controls, validated shelter data, privacy review and an outreach pilot are prerequisites for real use. Rate limits and billing alerts cannot guarantee a spending ceiling.

AI assistance included Claude for planning, code, testing and documentation, and ChatGPT for review, fixes, regression tests, comparison and submission drafting. Amazon Nova Lite is the configured runtime model.

Weather from [Open-Meteo](https://open-meteo.com/) (CC BY 4.0). Map data © OpenStreetMap contributors, tiles © CARTO. Leaflet, React Leaflet and Hind typeface. Source code under the MIT license.
