import type { BedCategory, Hold, RequestStatus, RescueRequest, Shelter } from '@alaav/core';
import type { AuditEvent, ConfirmResult, HoldResult, LeaseResult, PlaceHoldInput, Store } from './types.js';

const clone = <T>(x: T): T => structuredClone(x);

/**
 * In-process store. Every mutating method does its read-check-write without an `await` in between,
 * which makes it atomic under Node's single-threaded event loop — the same guarantee DynamoDB gives us
 * per item with a conditional write.
 */
export class MemoryStore implements Store {
  private shelters = new Map<string, Shelter>();
  private requests = new Map<string, RescueRequest>();
  private events: AuditEvent[] = [];
  private leases = new Map<string, { status: 'pending' | 'done'; leaseUntilMs: number }>();
  private quotas = new Map<string, number>();

  async acquireLease(key: string, leaseSeconds: number, _ttl: number, now: Date): Promise<LeaseResult> {
    const l = this.leases.get(key);
    if (l?.status === 'done') return { status: 'done' };
    if (l && l.leaseUntilMs > now.getTime()) return { status: 'busy', leaseUntilMs: l.leaseUntilMs };
    this.leases.set(key, { status: 'pending', leaseUntilMs: now.getTime() + leaseSeconds * 1000 });
    return { status: 'acquired' };
  }
  async completeLease(key: string) {
    this.leases.set(key, { status: 'done', leaseUntilMs: Infinity });
  }
  async releaseLease(key: string) {
    if (this.leases.get(key)?.status === 'pending') this.leases.delete(key);
  }
  async consumeQuota(name: string, limit: number, windowSeconds: number, now: Date) {
    const key = `${name}#${Math.floor(now.getTime() / 1000 / windowSeconds)}`;
    const used = this.quotas.get(key) ?? 0;
    if (used >= limit) return { allowed: false, used };
    this.quotas.set(key, used + 1);
    return { allowed: true, used: used + 1 };
  }

  async listShelters() {
    return [...this.shelters.values()].map(clone).sort((a, b) => a.shelterId.localeCompare(b.shelterId));
  }
  async getShelter(id: string) {
    const s = this.shelters.get(id);
    return s ? clone(s) : null;
  }
  async putShelter(s: Shelter) {
    this.shelters.set(s.shelterId, clone(s));
  }
  async deleteShelter(id: string) {
    this.shelters.delete(id);
  }

  async placeHold(i: PlaceHoldInput): Promise<HoldResult> {
    const s = this.shelters.get(i.shelterId);
    if (!s) return { ok: false, reason: 'NOT_FOUND' };
    const existing = s.holds[i.holdId];
    if (existing && (existing.requestId !== i.requestId || existing.category !== i.category)) {
      return { ok: false, reason: 'IDEMPOTENCY_CONFLICT' };
    }
    if (existing) return { ok: true, hold: clone(existing), replayed: true, shelter: clone(s) };
    if (s.capacity[i.category] <= 0) return { ok: false, reason: 'CATEGORY_NOT_OFFERED' };
    if (s.available[i.category] <= 0) {
      // Lazy reclamation: an expired hold must not block a live rescue.
      this.reclaimSync(s, i.now);
      if (s.available[i.category] <= 0) return { ok: false, reason: 'NO_BEDS' };
    }
    const hold: Hold = {
      holdId: i.holdId,
      requestId: i.requestId,
      category: i.category,
      createdAt: i.now.toISOString(),
      expiresAt: new Date(i.now.getTime() + i.ttlSeconds * 1000).toISOString(),
      expiresAtMs: i.now.getTime() + i.ttlSeconds * 1000,
      dispatcher: i.dispatcher,
    };
    s.available[i.category]--;
    s.holds[i.holdId] = hold;
    s.version++;
    s.updatedAt = i.now.toISOString();
    return { ok: true, hold: clone(hold), replayed: false, shelter: clone(s) };
  }

  async confirmHold(shelterId: string, holdId: string, now: Date): Promise<ConfirmResult> {
    const s = this.shelters.get(shelterId);
    if (!s) return 'NOT_FOUND';
    const h = s.holds[holdId];
    if (!h) return s.confirmed?.[holdId] ? 'CONFIRMED' : 'NOT_FOUND';
    // Grace: an expired hold that has not been reclaimed yet still owns its bed, so it can be confirmed.
    delete s.holds[holdId]; // bed stays taken: it is now occupied
    s.confirmed = { ...(s.confirmed ?? {}), [holdId]: { atMs: now.getTime() } };
    s.version++;
    s.updatedAt = now.toISOString();
    return 'CONFIRMED';
  }

  async pruneConfirmed(shelterId: string, beforeMs: number) {
    const s = this.shelters.get(shelterId);
    let n = 0;
    for (const [id, c] of Object.entries(s?.confirmed ?? {})) {
      if (c.atMs < beforeMs) {
        delete s!.confirmed![id];
        n++;
      }
    }
    return n;
  }

  async releaseHold(shelterId: string, holdId: string) {
    const s = this.shelters.get(shelterId);
    const h = s?.holds[holdId];
    if (!s || !h) return false;
    delete s.holds[holdId];
    s.available[h.category]++;
    s.version++;
    return true;
  }

  async reclaimExpired(shelterId: string, now: Date) {
    const s = this.shelters.get(shelterId);
    return s ? this.reclaimSync(s, now) : [];
  }

  private reclaimSync(s: Shelter, now: Date): Hold[] {
    const out: Hold[] = [];
    for (const h of Object.values(s.holds)) {
      if (h.expiresAtMs < now.getTime()) {
        delete s.holds[h.holdId];
        s.available[h.category]++;
        out.push(clone(h));
      }
    }
    if (out.length) s.version++;
    return out;
  }

  async adjustAvailable(shelterId: string, category: BedCategory, delta: number, now: Date) {
    const s = this.shelters.get(shelterId);
    if (!s) return null;
    const held = Object.values(s.holds).filter((h) => h.category === category).length;
    const next = s.available[category] + delta;
    if (next < 0 || next + held > s.capacity[category]) return null;
    s.available[category] = next;
    s.version++;
    s.updatedAt = now.toISOString();
    return clone(s);
  }

  async createRequest(r: RescueRequest) {
    const existing = this.requests.get(r.requestId);
    if (existing) return { request: clone(existing), replayed: true };
    this.requests.set(r.requestId, clone(r));
    return { request: clone(r), replayed: false };
  }
  async getRequest(id: string) {
    const r = this.requests.get(id);
    return r ? clone(r) : null;
  }
  async listRequests(statuses?: RequestStatus[]) {
    return [...this.requests.values()]
      .filter((r) => !statuses || statuses.includes(r.status))
      .map(clone)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  async transitionRequest(id: string, expect: { status: RequestStatus[]; holdId?: string }, patch: Partial<RescueRequest>) {
    const r = this.requests.get(id);
    if (!r || !expect.status.includes(r.status)) return null;
    if (expect.holdId !== undefined && r.holdId !== expect.holdId) return null;
    const next: RescueRequest = { ...r, ...patch };
    for (const k of Object.keys(patch) as (keyof RescueRequest)[]) if (patch[k] === undefined) delete next[k];
    this.requests.set(id, next);
    return clone(next);
  }
  async deleteAllRequests() {
    this.requests.clear();
  }

  async appendEvent(e: AuditEvent) {
    this.events.push(e);
    if (this.events.length > 500) this.events.shift();
  }
  async recentEvents(limit: number) {
    return this.events.slice(-limit).reverse();
  }
}
