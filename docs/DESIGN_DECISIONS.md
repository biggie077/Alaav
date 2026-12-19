# Design decisions

The choices that shape Alaav, what was rejected, and why. The mechanics are in ARCHITECTURE.md and ALGORITHMS.md.

## Problem and user

**User:** the night-shift dispatcher at a shelter control room or NGO helpline in Delhi. **Beneficiary:** people sleeping
rough on cold-wave nights, who usually can't report themselves. Delhi's shelter board (DUSIB) runs 197 permanent night
shelters: 153 for men, 17 for women, 19 for families and children, and 8 for special categories. On surge nights, reports
outnumber free beds near the hotspots, so *who* gets a bed matters more than how fast the first caller is served.

## Decisions

| Decision | Chosen | Rejected | Why |
|---|---|---|---|
| Who gets scarce beds | Min-cost flow over all waiting people (risk-weighted) | First come first served; an LLM ranking people | Optimal and checkable against brute force. FCFS leaves critical people outside on surge nights. A model's ranking can't be verified. |
| "Why this bed?" / "what if a shelter closes?" | Computed from the plan | An LLM agent explaining or re-planning | Both questions have exact answers. A generated explanation can be fluent and wrong. |
| Family capacity | Family **rooms**: one family per room, never split, group must fit the room | Beds by headcount | By headcount the problem becomes unsplittable flow / bin packing (NP-hard). Rooms keep it polynomial and match how family shelters allocate space. |
| Bed holds | One conditional `UpdateItem` per hold on the shelter's item (counters + holds map together) | `TransactWriteItems`; locks; a relational DB | DynamoDB serialises writes per item, so the one condition is the whole critical section. No transaction conflicts, half the write cost, no always-on database. |
| Hold expiry | Sweeper Lambda every minute + lazy reclaim on the next hold | DynamoDB TTL | TTL deletes "within a few days": fine for housekeeping, wrong for correctness. |
| Caretaker alerts | DynamoDB Streams → Lambda → SNS **email**, leased for dedupe, SQS DLQ | Calling SNS from the API; SMS | Holds never wait on (or fail because of) SNS. SMS to Indian numbers requires DLT registration with an operator first. |
| Field reports | Bedrock (Claude Haiku 4.5, India inference profile) as primary reader; keyword rules as fallback and second opinion; disagreements shown | Rules only; LLM only | Rules can't read negation ("nashe mein nahi hai"). An LLM can be unavailable or over budget, so the rules keep intake working and every fallback states its reason. |
| Voice notes | Browser → S3 presigned POST (≤ 2 MB) → Amazon Transcribe (hi-IN / en-IN) | Streaming transcription; audio through Lambda | Batch jobs are simple and cheap. Audio never passes through API Gateway or Lambda payload limits. |
| Risk score | Transparent heuristic (wind chill, hours to sunrise, vulnerabilities), every point explained | A trained model | There's no labelled outcome data for cold exposure among rough sleepers in India, so training would mean fitting invented labels. ALGORITHMS.md §4 describes the plan for when data exists. |
| Travel time | Straight line × 1.35 road factor at 22 km/h + 4 min, shown as "~N min (est.)" | A routing API | Deterministic and testable; the next step is Amazon Location route matrices. Yamuna crossings make some east–west trips slower than estimated. |
| Hosting | Serverless SAM stack: CloudFront + S3, API Gateway + Lambda, DynamoDB, EventBridge, SNS/SQS, Transcribe, Bedrock | EC2; containers | No idle cost, one-command deploy and teardown, HTTPS (needed for the microphone) from CloudFront, and parallel Lambdas for the race demo. |
| Public demo without login | Throttling, hourly caps on Bedrock/Transcribe/email (atomic DynamoDB counters), 2 MB upload cap, kill switch | Cognito login | Judges must be able to try it instantly; the guards bound the worst-case cost. Production would add Cognito for staff. |
| Stack layout | One SAM stack | Separate data and app stacks | One command to deploy and remove, and rollback is atomic. In production, tables and buckets would move to a retained data stack. |

## Known limits
- Shelter locations and bed counts in the demo are illustrative; `npm run import:shelters -w @alaav/api` loads a real list.
- Race tests run on dynalite (an in-process DynamoDB emulator); `scripts/smoke.sh` repeats the race on the deployed table.
- Single-region (deployed in ap-southeast-2, Sydney, because that is where the AWS account's existing project lives; ap-south-1, Mumbai, would cut API latency for Delhi users and needs no code change). DynamoDB, S3 and Lambda are multi-AZ there; nothing is multi-region.

## Sources for the problem context
- The Tribune, on DUSIB's 197 permanent night shelters: https://www.tribuneindia.com/news/delhi/govt-sets-up-250-winter-shelters-for-homeless
- DUSIB shelter detail pages (code, name, capacity, purpose), e.g. https://www.delhishelterboard.in/occupancy-report/ns-detail.php?nsid=50
- The Quint, on people refusing to move to shelters: https://www.thequint.com/news/india/delhi-homeless-shelter-prefer-roadside-cold
- IDR Online, on cold-wave deaths among Delhi's homeless: https://idronline.org/article/urban/the-toll-of-coldwaves-on-urban-homeless-populations/
