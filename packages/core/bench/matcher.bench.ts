/**
 * Reproducible benchmark: optimiser vs greedy FCFS on synthetic Delhi-sized instances.
 * Run: npm run bench   (numbers in docs come from this script — nothing is hand-typed)
 */
import { allocateGreedy, allocateOptimal } from '../src/matcher.js';
import { generateRequests, generateShelters } from '../src/synthetic.js';

const hotspots = [
  { lat: 28.6676, lng: 77.228 }, // Kashmere Gate
  { lat: 28.5893, lng: 77.2507 }, // Nizamuddin
  { lat: 28.643, lng: 77.2195 }, // New Delhi station
  { lat: 28.5672, lng: 77.21 }, // AIIMS
];

console.log('| shelters | requests | algo | reports served | critical reports served | risk served | mean travel HIGH+ (min) | compute ms |');
console.log('|---|---|---|---|---|---|---|---|');
for (const [S, R] of [
  [50, 50],
  [200, 200],
  [200, 500],
  [200, 1000],
] as const) {
  const shelters = generateShelters(S, 11);
  const requests = generateRequests(R, 12, undefined, hotspots);
  // Warm-up (JIT) then measure median of 5.
  allocateOptimal(requests, shelters);
  const times: number[] = [];
  let opt = allocateOptimal(requests, shelters);
  for (let i = 0; i < 5; i++) {
    opt = allocateOptimal(requests, shelters);
    times.push(opt.metrics.computeMs);
  }
  times.sort((a, b) => a - b);
  const greedy = allocateGreedy(requests, shelters);
  for (const res of [greedy, opt]) {
    const m = res.metrics;
    const ms = res === opt ? times[2]! : m.computeMs;
    console.log(
      `| ${S} | ${R} | ${res.algorithm} | ${m.served} | ${m.servedCritical}/${m.criticalTotal} | ${m.riskServed} | ${m.meanTravelHighRisk} | ${ms.toFixed(1)} |`,
    );
  }
  console.log(`|  |  | critical reports left on the street: greedy ${greedy.metrics.criticalTotal - greedy.metrics.servedCritical}, optimiser ${opt.metrics.criticalTotal - opt.metrics.servedCritical} |  |  |  |  |  |`);
}
