# Algorithms

All three pieces live in `packages/core` (pure TypeScript with no I/O). The API, the web app and the tests use the same code.

## 1. Cold-exposure risk score (`risk.ts`)

The score is a transparent triage heuristic on a 0–100 scale. **It is not a clinical model.** Every point it adds is
returned as an explanation line, so a dispatcher can see *why* someone is critical.

```
T_eff        = wind chill(T_overnight_min, wind)        # Environment Canada / JAG-TI formula, valid T ≤ 10 °C, V ≥ 4.8 km/h
severity     = clamp((18 − T_eff) / 18, 0, 1)
thermal      = 45 × severity
exposure     = 15 × clamp(hours_until_sunrise / 10, 0, 1)
vulnerability= Σ points(flag) × (0.4 + 0.6 × severity)  # vulnerabilities weigh more on colder nights
score        = round(clamp(thermal + exposure + vulnerability, 0, 100))
band         = CRITICAL ≥ 70, HIGH ≥ 50, MODERATE ≥ 30, else LOW
```
Flag points at maximum cold: medical 14, elderly 12, child 12, wet clothing 12, no blanket 10, pregnant 10, intoxicated 8,
limited mobility 4.

**Properties that are tested:**
* Wind chill matches published reference values: (0 °C, 10 km/h) → −3.3 and (−10 °C, 20 km/h) → −17.9.
* The score is monotonic in every flag and in temperature, and clamped to [0, 100].
* Sunrise rolls over to the next day correctly, and bad timestamps degrade to 8 h.

The score is **recalculated on every read** with the current weather and time. A person waiting at 3 AM has fewer hours
until sunrise but a colder night ahead, and the queue reorders by itself.

## 2. Risk-weighted bed allocation, min-cost flow (`matcher.ts`, `mcf.ts`)

**Problem.** There are R waiting people and S shelters, each with free beds per category (men, women, family). Find the
allocation that

1. maximises Σ(score + 1) over the people who get a bed (people at higher risk get beds first; everyone counts at least 1), then
2. minimises Σ travel_minutes × w(score), where w = 1 + score/50 ∈ [1, 3] (higher-risk people ride shorter), plus a +15-minute
   penalty when a person needing medical help goes to a shelter without a medical desk,

subject to the hard constraints: category match, wheelchair → accessible shelter, travel ≤ 60 min, and capacity.

**Reduction to min-cost flow.**
```
S ──(cap 1, 0)──▶ request_i ──(cap 1, cost = round(100 · (travel + medPenalty) · w_i))──▶ (shelter_j, category) ──(cap free_jc, 0)──▶ T
                       └────(cap 1, cost = 100 000 · (score_i + 1))  "unserved"  ──────────────────────────────────────────▶ T
```
Every request sends exactly one unit, either to a bed or along its "unserved" edge, so a min-cost flow of value R is exactly
an optimal allocation. The unserved penalty per point (100,000) is larger than the most expensive possible trip
(60 min × 3 × 100 = 18,000). That makes the solver prefer sheltering a higher-risk person over saving van minutes.

**Solver.** Successive Shortest Paths with Dijkstra (binary heap) on reduced costs and Johnson potentials. All forward costs
are ≥ 0 at construction, so zero initial potentials are valid. After each augmentation, `π(v) += min(dist(v), dist(t))`
keeps every residual reduced cost ≥ 0. That allows **early exit** as soon as `t` is settled, which made the 1000-request
case about 2.6× faster.

**Complexity.** V = R + 3S + 2, E = O(R·S). There are R augmentations, each O(E log V), so the total is
**O(R² S log V)** in the worst case. In practice most augmentations are short paths (request → shelter → T).

**Why not Hungarian or greedy?** Hungarian needs a square cost matrix with each bed expanded into its own column (hundreds of
columns per shelter). Min-cost flow handles capacities natively. Greedy first-come-first-served is what happens today, and
we beat it (below).

**Edge cases handled and tested:** no shelters; no requests; a category nobody offers; a wheelchair user with no accessible
shelter in range; everyone out of range; two requests competing for one bed (the later, higher-risk report wins, see the
`gives the last bed to the higher-risk person` test); duplicate requests in a commit (`400`); and plans that went stale before
commit (holds decide per row).

**A finding from benchmarking.** Pruning each request to its k = 12 cheapest shelters is a common trick, and it is
**unsafe during surges**. When 1,000 reports cluster around four hotspots, they all share the same 12 shelters. Those fill
up, and 826 people were served instead of 957, even though beds existed further away. Sparsification is therefore opt-in
(`kNearest`), and the default graph is exact. A test checks that k = 12 stays within 1% of exact when demand is *uniform*.

### Correctness evidence (actual test runs)

* `mcf.test.ts`: the min-cost-flow result equals a brute-force assignment on **300 random instances**, and the
  negative-reduced-cost rerouting case is covered.
* `matcher.test.ts`: the allocation objective equals **exhaustive search over every feasible allocation on 200 random small
  instances**. Optimal is never worse than greedy on **100 medium instances**, and capacity, category and wheelchair
  constraints are checked on every result.

### Benchmark (synthetic Delhi-sized instances, `npm run bench`)

Run on the build machine (2 vCPU Intel Xeon, Node 22). Demand clustered around Kashmere Gate, Nizamuddin, New Delhi station
and AIIMS. "Critical served" = CRITICAL-band reports who got a bed.

| shelters | requests | algo | served | critical served | risk served | mean travel HIGH+ (min) | compute ms |
|---|---|---|---|---|---|---|---|
| 50 | 50 | greedy-fcfs | 50 | 18/18 | 3311 | 17.7 | 7.6 |
| 50 | 50 | min-cost-flow | 50 | 18/18 | 3311 | 16.9 | 2.4 |
|  |  | critical reports unassigned: greedy 0, optimiser 0 |  |  |  |  |  |
| 200 | 200 | greedy-fcfs | 199 | 76/77 | 13227 | 11.2 | 6.2 |
| 200 | 200 | min-cost-flow | 200 | 77/77 | 13304 | 11.2 | 40.0 |
|  |  | critical reports unassigned: greedy 1, optimiser 0 |  |  |  |  |  |
| 200 | 500 | greedy-fcfs | 499 | 168/169 | 32687 | 15.8 | 12.7 |
| 200 | 500 | min-cost-flow | 500 | 169/169 | 32764 | 14.5 | 270.4 |
|  |  | critical reports unassigned: greedy 1, optimiser 0 |  |  |  |  |  |
| 200 | 1000 | greedy-fcfs | 956 | 303/329 | 62239 | 23.5 | 21.4 |
| 200 | 1000 | min-cost-flow | 957 | 329/329 | 62789 | 21.8 | 1546.5 |
|  |  | critical reports unassigned: greedy 26, optimiser 0 |  |  |  |  |  |

These benchmark counts are reports. In this fixture 26 critical reports were unassigned with FCFS and zero with flow. Outcomes vary with capacities, risk weights and demand.


On the built-in **cold-wave surge night** (60 reports / 74 people, 32 free places, 6 °C with a 5 °C low, wind 8 km/h,
23:30 IST), both methods fill all 32 places, but first come leaves **4 of the 10 critical people** outside and Alaav leaves
**none**. (Counts in people; the 8 critical reports include families.) Alaav shelters
38 of the 45 high- or critical-risk people (first come: 23), cuts the average van time of high-risk reports from 20.1 to 12.4 min, and sends 6
medical cases to shelters with a medical desk (first come: 0). On the ordinary-night preset (34 reports / 48 people, 43 places) both shelter
the same people, and the gain is shorter rides for the high-risk ones (16.1 → 12.9 min).

## 2b. Explanations and what-if (`explain.ts`)

**"Why this bed?"** For a person assigned to shelter *s*, the function lists every compatible shelter with free beds that
is *closer* than *s* and says why it wasn't used: it has no medical desk (when the person needs one), or its beds went to
named people with higher risk, or, if a lower-risk person took it, that person had no other reachable bed. For people
left without a bed it names who took the nearest beds and suggests the interim action (blanket and tea). Because it's
derived from the plan's own assignments, the explanation can never contradict the decision. That's the reason it isn't an
LLM: a model asked to justify a plan can produce a fluent reason that's false.

**What if a shelter closes?** Re-run the optimiser without the closed shelters and diff against the baseline plan: who
*moves* (and how many extra minutes), who *loses a bed*, and how many free beds disappear. One extra min-cost-flow solve,
so it's as fast as planning. It's tested to never assign anyone to a closed shelter.

## 3. Concurrency-safe bed holds (`apps/api/src/store/dynamo.ts`)

| Operation | DynamoDB call | Condition |
|---|---|---|
| hold | `UpdateItem SET available.c = available.c − 1, holds.h = :hold` | `attribute_exists(shelterId) AND capacity.c > 0 AND available.c >= 1 AND attribute_not_exists(holds.h)` |
| confirm (arrive) | `UpdateItem REMOVE holds.h` | `attribute_exists(holds.h)` |
| release | `UpdateItem REMOVE holds.h SET available.c = available.c + 1` | `attribute_exists(holds.h) AND holds.h.category = :c` |
| reclaim expired | same as release | `… AND holds.h.expiresAtMs < :now` |
| staff adjust | `UpdateItem SET available.c = :n` | `version = :expected` (optimistic, up to 10 tries, exponential backoff with full jitter) |
| request transition | `UpdateItem SET status …` | `status IN (:expected) [AND holdId = :h]` |

Why this is linearizable per shelter: every mutation of a shelter's beds is a single conditional write on one item, and
DynamoDB serialises writes per item. A hold and its request are two items, so they're linked by a **saga**: shelter write →
request CAS → compensating release on failure, with expiry and the sweeper as the backstop if the process dies in between.
This avoids `TransactWriteItems` (2× write cost, a 100-item limit, and transaction conflicts under contention) without
giving up safety.

## 4. When a trained model would be justified (future work)

There's no labelled outcome data today, so the score is hand-weighted and says so. With NGO data (encounters → outcome within
24 h, de-identified), the plan would be:

1. Put the data in S3 under `s3://alaav-ml-<acct>/risk/{train,validation,test}/` as Parquet, split by *night* to avoid leakage.
2. Train a calibrated gradient-boosted classifier (scikit-learn `HistGradientBoostingClassifier` + isotonic calibration) as a
   SageMaker training job on `ml.m5.large` with the managed scikit-learn container. Spot instances work for this size.
3. Evaluate with AUROC, calibration (Brier score) and recall at the CRITICAL threshold on a held-out set of nights.
4. Deploy **in-process** (export to ONNX and load it in the Lambda) rather than to an always-on endpoint. The model is tiny,
   and an endpoint would cost money 24/7.
5. Keep the current model as a monotonic fallback, and A/B the two on the shadow queue before switching.
