import { createHash, randomUUID } from 'node:crypto';
import {
  isCompatible,
  allocateGreedy,
  allocateOptimal,
  assessRisk,
  type RescueRequest,
  type Shelter,
  type WeatherSnapshot,
  whatIfClosed,
} from '@alaav/core';
import { ApiError } from '../http.js';
import { log, metric } from '../logger.js';
import type { Store } from '../store/types.js';

export const holdIdFor = (idempotencyKey: string) =>
  'H-' + createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 20);

export type HoldOutcome =
  | { status: 'HELD'; requestId: string; shelterId: string; holdId: string; expiresAt: string; replayed: boolean }
  | { status: 'NO_BEDS' | 'SHELTER_NOT_FOUND' | 'CATEGORY_NOT_OFFERED' | 'REQUEST_NOT_OPEN' | 'REQUEST_NOT_FOUND' | 'INCOMPATIBLE' | 'IDEMPOTENCY_CONFLICT'; requestId: string; shelterId: string };

/**
 * Hold a bed for a rescue request. Two separate conditional writes (shelter item, then request item):
 *   1. shelter: atomically decrement available[c] and record the hold   (idempotent on holdId)
 *   2. request: CAS status open → held                                    (fails if another dispatcher won)
 * If (2) fails we compensate by releasing the hold (saga-style). If the process dies between the two,
 * the hold simply expires and the sweeper returns the bed — the system self-heals without a transaction.
 */
export async function holdForRequest(
  store: Store,
  args: { requestId: string; shelterId: string; dispatcher: string; idempotencyKey: string; ttlSeconds: number; now: Date },
): Promise<HoldOutcome> {
  const { requestId, shelterId } = args;
  const req = await store.getRequest(requestId);
  if (!req) return { status: 'REQUEST_NOT_FOUND', requestId, shelterId };
  const holdId = holdIdFor(args.idempotencyKey);

  if (req.status === 'held' && req.holdId === holdId) {
    if (req.shelterId !== shelterId) return { status: 'IDEMPOTENCY_CONFLICT', requestId, shelterId };
    return { status: 'HELD', requestId, shelterId, holdId, expiresAt: req.holdExpiresAt!, replayed: true };
  }
  if (req.status !== 'open') return { status: 'REQUEST_NOT_OPEN', requestId, shelterId };

  const shelter = await store.getShelter(shelterId);
  if (shelter && !isCompatible(req, shelter)) return { status: 'INCOMPATIBLE', requestId, shelterId };

  const res = await store.placeHold({
    shelterId,
    category: req.category,
    holdId,
    requestId,
    dispatcher: args.dispatcher,
    ttlSeconds: args.ttlSeconds,
    now: args.now,
  });
  if (!res.ok) {
    metric('HoldRejected', 1, 'Count', { Reason: res.reason });
    return { status: res.reason === 'NOT_FOUND' ? 'SHELTER_NOT_FOUND' : res.reason, requestId, shelterId };
  }

  const updated = await store.transitionRequest(
    requestId,
    { status: ['open'] },
    { status: 'held', shelterId, holdId, holdExpiresAt: res.hold.expiresAt, updatedAt: args.now.toISOString() },
  );
  if (!updated) {
    const again = await store.getRequest(requestId);
    if (again?.status === 'held' && again.holdId === holdId && again.shelterId === shelterId) {
      return { status: 'HELD', requestId, shelterId, holdId, expiresAt: res.hold.expiresAt, replayed: true };
    }
    await store.releaseHold(shelterId, holdId); // compensation
    metric('HoldCompensated', 1);
    return { status: 'REQUEST_NOT_OPEN', requestId, shelterId };
  }
  metric('HoldPlaced', 1);
  await store.appendEvent({
    at: args.now.toISOString(),
    type: 'HOLD_PLACED',
    requestId,
    shelterId,
    detail: `${req.category} bed held for ${Math.round(args.ttlSeconds / 60)} min by ${args.dispatcher}`,
  });
  return { status: 'HELD', requestId, shelterId, holdId, expiresAt: res.hold.expiresAt, replayed: res.replayed };
}

/** Bounded-parallelism map (avoids a thundering herd against one hot shelter item). */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Risk is a function of *current* weather and time-to-sunrise, so it is re-evaluated on every read. */
export function withFreshRisk(r: RescueRequest, weather: WeatherSnapshot, now: Date): RescueRequest {
  return { ...r, risk: assessRisk(r.flags, weather, now) };
}

export async function buildPlan(
  store: Store,
  weather: WeatherSnapshot,
  now: Date,
  opts: { maxTravelMinutes?: number; requestIds?: string[]; closedShelterIds?: string[] },
) {
  const [allShelters, openReqs] = await Promise.all([store.listShelters(), store.listRequests(['open'])]);
  const shelters = allShelters.filter((s) => !s.shelterId.startsWith('RACE-'));
  let requests = openReqs.map((r) => withFreshRisk(r, weather, now));
  if (opts.requestIds) {
    const want = new Set(opts.requestIds);
    requests = requests.filter((r) => want.has(r.requestId));
  }
  const matchOpts = opts.maxTravelMinutes ? { maxTravelMinutes: opts.maxTravelMinutes } : {};
  const optimal = allocateOptimal(requests, shelters, matchOpts);
  const greedy = allocateGreedy(requests, shelters, matchOpts);
  metric('AllocationComputeMs', optimal.metrics.computeMs, 'Milliseconds');
  metric('AllocationRequests', requests.length);
  const whatIf = opts.closedShelterIds?.length
    ? whatIfClosed(requests, shelters, opts.closedShelterIds, optimal, matchOpts)
    : undefined;
  return { planId: `P-${randomUUID()}`, computedAt: now.toISOString(), weather, optimal, greedy, whatIf };
}

export async function commitPlan(
  store: Store,
  args: { planId: string; dispatcher: string; assignments: { requestId: string; shelterId: string }[]; ttlSeconds: number; now: Date },
) {
  const seen = new Set<string>();
  for (const a of args.assignments) {
    if (seen.has(a.requestId)) throw new ApiError(400, 'DUPLICATE_REQUEST', `Request ${a.requestId} appears twice in the plan`);
    seen.add(a.requestId);
  }
  const outcomes = await mapLimit(args.assignments, 8, (a) =>
    holdForRequest(store, {
      requestId: a.requestId,
      shelterId: a.shelterId,
      dispatcher: args.dispatcher,
      idempotencyKey: `${args.planId}:${a.requestId}`,
      ttlSeconds: args.ttlSeconds,
      now: args.now,
    }),
  );
  const held = outcomes.filter((o) => o.status === 'HELD').length;
  return { planId: args.planId, held, conflicts: outcomes.length - held, outcomes };
}

/**
 * A hold older than this whose request doesn't point at it was left by a crashed invocation: the API Lambda
 * times out after 15 s, so nothing can still be about to write the request.
 */
export const ORPHAN_GRACE_MS = 60_000;
/** Check-in records are kept this long so interrupted check-ins can be completed, then pruned. */
export const CONFIRMED_RETENTION_MS = 48 * 3_600_000;

export interface SweepResult {
  reclaimed: number;
  orphansReleased: number;
  requestsReopened: number;
  checkinsCompleted: number;
  errors: number;
}

/**
 * Self-healing reconciliation, run every minute by EventBridge. The shelter item is the source of truth for
 * beds; the requests table is a projection of it, and every step here is a conditional write, so re-running
 * after any partial failure converges and never returns a bed twice.
 *
 *  1. Expired holds → return the bed (conditional on the hold still existing and being expired), then reopen
 *     the request (conditional on it still pointing at that hold).
 *  2. Orphan holds → a hold > 60 s old that no request points at (the API died between its two writes, or a
 *     release died halfway) is released early instead of locking a bed until expiry.
 *  3. Stuck requests → a request still "held" whose hold is gone: if the shelter recorded a check-in for it,
 *     finish the check-in (sheltered); otherwise the bed was already returned, so reopen it. This heals a sweep
 *     that returned the bed but crashed before step 1's second write.
 * Each item is handled in its own try/catch so one throttled write can't stop the rest of the sweep.
 */
export async function sweepExpiredHolds(store: Store, now: Date): Promise<SweepResult> {
  const r: SweepResult = { reclaimed: 0, orphansReleased: 0, requestsReopened: 0, checkinsCompleted: 0, errors: 0 };
  const t = now.getTime();
  const fail = (step: string, e: unknown, extra: Record<string, unknown> = {}) => {
    r.errors++;
    log('warn', 'sweep step failed (will retry next minute)', { step, error: String(e), ...extra });
  };
  const reopen = async (requestId: string, holdId: string) =>
    store.transitionRequest(
      requestId,
      { status: ['held'], holdId },
      { status: 'open', shelterId: undefined, holdId: undefined, holdExpiresAt: undefined, updatedAt: now.toISOString() },
    );

  const shelters: Shelter[] = await store.listShelters();
  for (const s of shelters) {
    const holds = Object.values(s.holds ?? {});

    // 1. expired holds
    if (holds.some((h) => h.expiresAtMs < t)) {
      let returned: Awaited<ReturnType<Store['reclaimExpired']>> = [];
      try {
        returned = await store.reclaimExpired(s.shelterId, now);
      } catch (e) {
        fail('reclaimExpired', e, { shelterId: s.shelterId });
      }
      for (const h of returned) {
        r.reclaimed++;
        try {
          if (await reopen(h.requestId, h.holdId)) r.requestsReopened++;
          await store.appendEvent({
            at: now.toISOString(), type: 'HOLD_EXPIRED', requestId: h.requestId, shelterId: s.shelterId,
            detail: `Hold expired; ${h.category} bed returned and request reopened`,
          });
        } catch (e) {
          fail('reopenAfterExpiry', e, { requestId: h.requestId }); // step 3 heals this on a later sweep
        }
      }
    }

    // 2. orphan holds (sandbox race shelters are short-lived and skipped)
    if (!s.shelterId.startsWith('RACE-')) {
      for (const h of holds.filter((x) => x.expiresAtMs >= t && t - Date.parse(x.createdAt) > ORPHAN_GRACE_MS)) {
        try {
          const req = await store.getRequest(h.requestId);
          if (req && req.status === 'held' && req.holdId === h.holdId && req.shelterId === s.shelterId) continue; // healthy
          if (await store.releaseHold(s.shelterId, h.holdId)) {
            r.orphansReleased++;
            await store.appendEvent({
              at: now.toISOString(), type: 'ORPHAN_HOLD_RELEASED', requestId: h.requestId, shelterId: s.shelterId,
              detail: `Released a ${h.category} bed held by an interrupted request`,
            });
          }
        } catch (e) {
          fail('orphanHold', e, { holdId: h.holdId });
        }
      }
    }

    // housekeeping
    if (Object.values(s.confirmed ?? {}).some((c) => c.atMs < t - CONFIRMED_RETENTION_MS)) {
      try {
        await store.pruneConfirmed(s.shelterId, t - CONFIRMED_RETENTION_MS);
      } catch (e) {
        fail('pruneConfirmed', e, { shelterId: s.shelterId });
      }
    }
  }

  // 3. stuck requests (re-read shelters after step 1 so we see what this sweep changed)
  try {
    const held = (await store.listRequests(['held'])).filter(
      (q) => q.holdId && q.shelterId && q.holdExpiresAt && Date.parse(q.holdExpiresAt) < t - ORPHAN_GRACE_MS,
    );
    const fresh = new Map<string, Shelter | null>();
    for (const q of held) {
      try {
        if (!fresh.has(q.shelterId!)) fresh.set(q.shelterId!, await store.getShelter(q.shelterId!));
        const sh = fresh.get(q.shelterId!);
        if (sh?.holds?.[q.holdId!]) continue; // still held: step 1 will reclaim it once expired
        if (sh?.confirmed?.[q.holdId!]) {
          const done = await store.transitionRequest(
            q.requestId,
            { status: ['held'], holdId: q.holdId! },
            { status: 'sheltered', holdExpiresAt: undefined, updatedAt: now.toISOString() },
          );
          if (done) r.checkinsCompleted++;
        } else if (await reopen(q.requestId, q.holdId!)) {
          r.requestsReopened++;
          await store.appendEvent({
            at: now.toISOString(), type: 'REQUEST_REOPENED', requestId: q.requestId, shelterId: q.shelterId,
            detail: 'Hold was already gone; report reopened so it can be planned again',
          });
        }
      } catch (e) {
        fail('stuckRequest', e, { requestId: q.requestId });
      }
    }
  } catch (e) {
    fail('listHeld', e);
  }

  if (r.reclaimed) metric('HoldsReclaimed', r.reclaimed);
  if (r.orphansReleased) metric('OrphanHoldsReleased', r.orphansReleased);
  if (r.requestsReopened) metric('RequestsReopened', r.requestsReopened);
  if (r.checkinsCompleted) metric('CheckinsCompleted', r.checkinsCompleted);
  if (r.errors) metric('SweepErrors', r.errors);
  return r;
}
