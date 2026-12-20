import type { BedCategory, Hold, RequestStatus, RescueRequest, Shelter } from '@alaav/core';

export type HoldResult =
  | { ok: true; hold: Hold; replayed: boolean; shelter: Shelter }
  | { ok: false; reason: 'NOT_FOUND' | 'NO_BEDS' | 'CATEGORY_NOT_OFFERED' | 'IDEMPOTENCY_CONFLICT' };

export type ConfirmResult = 'CONFIRMED' | 'NOT_FOUND';

export type LeaseResult = { status: 'acquired' } | { status: 'done' } | { status: 'busy'; leaseUntilMs: number };

export interface PlaceHoldInput {
  shelterId: string;
  category: BedCategory;
  holdId: string;
  requestId: string;
  dispatcher: string;
  ttlSeconds: number;
  now: Date;
}

export interface AuditEvent {
  at: string;
  type: string;
  requestId?: string;
  shelterId?: string;
  detail: string;
}

/**
 * Persistence boundary. Two implementations share one contract test-suite:
 *  - MemoryStore: local dev + unit tests
 *  - DynamoStore: production (and integration tests against dynalite)
 *
 * Invariant enforced by every implementation, per shelter and category:
 *     0 <= available[c]   and   available[c] + |active holds in c| <= capacity[c]
 */
export interface Store {
  listShelters(): Promise<Shelter[]>;
  getShelter(id: string): Promise<Shelter | null>;
  putShelter(s: Shelter): Promise<void>;
  deleteShelter(id: string): Promise<void>;

  /** Atomically take one free bed and record a hold. Idempotent on holdId. */
  placeHold(input: PlaceHoldInput): Promise<HoldResult>;
  /**
   * Hold → occupied bed, recording the check-in on the shelter item in the same write. Idempotent: confirming
   * an already-confirmed hold returns CONFIRMED. NOT_FOUND means the hold was released or reclaimed.
   */
  confirmHold(shelterId: string, holdId: string, now: Date): Promise<ConfirmResult>;
  /** Remove check-in records older than `beforeMs` (housekeeping). */
  pruneConfirmed(shelterId: string, beforeMs: number): Promise<number>;
  /** Give the bed back. Returns false if the hold no longer exists (already released/expired/confirmed). */
  releaseHold(shelterId: string, holdId: string): Promise<boolean>;
  /** Return beds from expired holds. Returns the reclaimed holds. */
  reclaimExpired(shelterId: string, now: Date): Promise<Hold[]>;
  /** Walk-ins / check-outs reported by shelter staff. Bounded so the invariant can never break. */
  adjustAvailable(shelterId: string, category: BedCategory, delta: number, now: Date): Promise<Shelter | null>;

  /** Insert-if-absent. Returns the stored request and whether it already existed (idempotent replay). */
  createRequest(r: RescueRequest): Promise<{ request: RescueRequest; replayed: boolean }>;
  getRequest(id: string): Promise<RescueRequest | null>;
  listRequests(statuses?: RequestStatus[]): Promise<RescueRequest[]>;
  /** Compare-and-set on status (and optionally holdId). Returns null if the precondition failed. */
  transitionRequest(
    id: string,
    expect: { status: RequestStatus[]; holdId?: string },
    patch: Partial<RescueRequest>,
  ): Promise<RescueRequest | null>;
  deleteAllRequests(): Promise<void>;

  /**
   * Lease for a side effect driven by an at-least-once stream (e.g. "email the caretaker about hold H").
   *  - 'acquired': caller should do the work, then completeLease (or releaseLease on failure)
   *  - 'done':     someone already did it — skip
   *  - 'busy':     someone holds an unexpired lease (or crashed holding it; it becomes takeable at leaseUntil)
   */
  acquireLease(key: string, leaseSeconds: number, ttlSeconds: number, now: Date): Promise<LeaseResult>;
  completeLease(key: string, now: Date): Promise<void>;
  releaseLease(key: string): Promise<void>;

  /**
   * Fixed-window rate limit shared by every Lambda instance: atomically counts one use of `name` in the
   * current window and says whether it was within `limit`. Caps spend on paid services behind public routes.
   */
  consumeQuota(name: string, limit: number, windowSeconds: number, now: Date): Promise<{ allowed: boolean; used: number }>;

  appendEvent(e: AuditEvent): Promise<void>;
  recentEvents(limit: number, now?: Date): Promise<AuditEvent[]>;
}
