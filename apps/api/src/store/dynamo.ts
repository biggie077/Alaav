import { ConditionalCheckFailedException, DynamoDBClient, type DynamoDBClientConfig } from '@aws-sdk/client-dynamodb';
import {
  BatchWriteCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { BedCategory, Hold, RequestStatus, RescueRequest, Shelter } from '@alaav/core';
import type { AuditEvent, ConfirmResult, HoldResult, LeaseResult, PlaceHoldInput, Store } from './types.js';

export interface DynamoTables {
  shelters: string;
  requests: string;
  events: string;
}

const isConditionFail = (e: unknown) =>
  e instanceof ConditionalCheckFailedException || (e as { name?: string })?.name === 'ConditionalCheckFailedException';

/**
 * Partition key of the audit log: the *night* in IST, running noon to noon, so "tonight's activity"
 * doesn't split at midnight (00:30 still belongs to the night that started the evening before).
 */
export const istNight = (d: Date) => new Date(d.getTime() + 330 * 60_000 - 12 * 3_600_000).toISOString().slice(0, 10);

/**
 * DynamoDB implementation.
 *
 * Key design decision: a shelter's free-bed counters AND its active holds live on the SAME item.
 * DynamoDB guarantees atomicity per item, so a single conditional UpdateItem both checks
 * `available[c] >= 1` and decrements it — no read-modify-write race, no distributed lock and no
 * cross-item transaction. Hundreds of Lambdas can race for the last bed and exactly one wins.
 */
export class DynamoStore implements Store {
  private readonly doc: DynamoDBDocumentClient;

  constructor(
    private readonly tables: DynamoTables,
    clientConfig: DynamoDBClientConfig = {},
  ) {
    // SDK v3 standard retry mode: exponential backoff with jitter for throttling/5xx, 3 attempts.
    const client = new DynamoDBClient({ maxAttempts: 3, ...clientConfig });
    this.doc = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  }

  // ---------- shelters ----------
  async listShelters(): Promise<Shelter[]> {
    const out: Shelter[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const res = await this.doc.send(new ScanCommand({ TableName: this.tables.shelters, ExclusiveStartKey }));
      out.push(...((res.Items ?? []) as Shelter[]));
      ExclusiveStartKey = res.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return out.sort((a, b) => a.shelterId.localeCompare(b.shelterId));
  }

  async getShelter(id: string): Promise<Shelter | null> {
    const res = await this.doc.send(new GetCommand({ TableName: this.tables.shelters, Key: { shelterId: id }, ConsistentRead: true }));
    return (res.Item as Shelter) ?? null;
  }

  async putShelter(s: Shelter): Promise<void> {
    await this.doc.send(new PutCommand({ TableName: this.tables.shelters, Item: s }));
  }

  async deleteShelter(id: string): Promise<void> {
    await this.doc.send(new DeleteCommand({ TableName: this.tables.shelters, Key: { shelterId: id } }));
  }

  async placeHold(i: PlaceHoldInput, attempt = 0): Promise<HoldResult> {
    const expiresAtMs = i.now.getTime() + i.ttlSeconds * 1000;
    const hold: Hold = {
      holdId: i.holdId,
      requestId: i.requestId,
      category: i.category,
      createdAt: i.now.toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
      dispatcher: i.dispatcher,
    };
    try {
      const res = await this.doc.send(
        new UpdateCommand({
          TableName: this.tables.shelters,
          Key: { shelterId: i.shelterId },
          UpdateExpression: 'SET #av.#c = #av.#c - :one, #holds.#h = :hold, #ver = #ver + :one, #upd = :now',
          ConditionExpression:
            'attribute_exists(#sid) AND #cap.#c > :zero AND #av.#c >= :one AND attribute_not_exists(#holds.#h)',
          ExpressionAttributeNames: {
            '#sid': 'shelterId',
            '#av': 'available',
            '#cap': 'capacity',
            '#holds': 'holds',
            '#ver': 'version',
            '#upd': 'updatedAt',
            '#c': i.category,
            '#h': i.holdId,
          },
          ExpressionAttributeValues: { ':one': 1, ':zero': 0, ':hold': hold, ':now': i.now.toISOString() },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return { ok: true, hold, replayed: false, shelter: res.Attributes as Shelter };
    } catch (e) {
      if (!isConditionFail(e)) throw e;
    }
    // The write was rejected. Read once (strongly consistent) to explain why.
    const s = await this.getShelter(i.shelterId);
    if (!s) return { ok: false, reason: 'NOT_FOUND' };
    const existing = s.holds?.[i.holdId];
    if (existing && (existing.requestId !== i.requestId || existing.category !== i.category)) {
      return { ok: false, reason: 'IDEMPOTENCY_CONFLICT' };
    }
    if (existing) return { ok: true, hold: existing, replayed: true, shelter: s }; // idempotent retry
    if ((s.capacity?.[i.category] ?? 0) <= 0) return { ok: false, reason: 'CATEGORY_NOT_OFFERED' };
    // Lazy reclamation: DynamoDB TTL can lag by hours, so expired holds are reclaimed on demand.
    if (attempt === 0 && Object.values(s.holds ?? {}).some((h) => h.category === i.category && h.expiresAtMs < i.now.getTime())) {
      await this.reclaimExpired(i.shelterId, i.now);
      return this.placeHold(i, 1);
    }
    return { ok: false, reason: 'NO_BEDS' };
  }

  async confirmHold(shelterId: string, holdId: string, now: Date, attempt = 0): Promise<ConfirmResult> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tables.shelters,
          Key: { shelterId },
          // Remove the hold and record the check-in in ONE write, so "arrived" vs "expired" is never ambiguous later.
          UpdateExpression: 'REMOVE #holds.#h SET #conf.#h = :c, #ver = #ver + :one, #upd = :now',
          // Expiry makes a hold *reclaimable*, not gone: until the sweeper (or a lazy reclaim) removes it,
          // nobody else can have that bed, so a late arrival may still confirm. Sweeper vs confirm is
          // serialised by DynamoDB on this one item — exactly one of them wins.
          ConditionExpression: 'attribute_exists(#holds.#h)',
          ExpressionAttributeNames: { '#holds': 'holds', '#h': holdId, '#conf': 'confirmed', '#ver': 'version', '#upd': 'updatedAt' },
          ExpressionAttributeValues: { ':one': 1, ':now': now.toISOString(), ':c': { atMs: now.getTime() } },
        }),
      );
      return 'CONFIRMED';
    } catch (e) {
      // Shelters written before the `confirmed` map existed: create it once, then retry.
      if ((e as { name?: string })?.name === 'ValidationException' && attempt === 0) {
        await this.doc.send(
          new UpdateCommand({
            TableName: this.tables.shelters,
            Key: { shelterId },
            UpdateExpression: 'SET #conf = if_not_exists(#conf, :empty)',
            ConditionExpression: 'attribute_exists(shelterId)',
            ExpressionAttributeNames: { '#conf': 'confirmed' },
            ExpressionAttributeValues: { ':empty': {} },
          }),
        );
        return this.confirmHold(shelterId, holdId, now, 1);
      }
      if (!isConditionFail(e)) throw e;
      const s = await this.getShelter(shelterId);
      return s?.confirmed?.[holdId] ? 'CONFIRMED' : 'NOT_FOUND'; // idempotent replay of a check-in
    }
  }

  async pruneConfirmed(shelterId: string, beforeMs: number): Promise<number> {
    const s = await this.getShelter(shelterId);
    const old = Object.entries(s?.confirmed ?? {}).filter(([, c]) => c.atMs < beforeMs);
    let n = 0;
    for (const [id] of old) {
      try {
        await this.doc.send(
          new UpdateCommand({
            TableName: this.tables.shelters,
            Key: { shelterId },
            UpdateExpression: 'REMOVE #conf.#h',
            ConditionExpression: 'attribute_exists(#conf.#h)',
            ExpressionAttributeNames: { '#conf': 'confirmed', '#h': id },
          }),
        );
        n++;
      } catch (e) {
        if (!isConditionFail(e)) throw e;
      }
    }
    return n;
  }

  async releaseHold(shelterId: string, holdId: string): Promise<boolean> {
    const s = await this.getShelter(shelterId);
    const h = s?.holds?.[holdId];
    if (!h) return false;
    return this.returnBed(shelterId, h, null);
  }

  /** Conditionally remove a hold and give its bed back. `expiredBefore` restricts it to expired holds. */
  private async returnBed(shelterId: string, h: Hold, expiredBefore: number | null): Promise<boolean> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tables.shelters,
          Key: { shelterId },
          UpdateExpression: 'REMOVE #holds.#h SET #av.#c = #av.#c + :one, #ver = #ver + :one',
          ConditionExpression:
            'attribute_exists(#holds.#h) AND #holds.#h.#cat = :c' + (expiredBefore !== null ? ' AND #holds.#h.#exp < :now' : ''),
          ExpressionAttributeNames: {
            '#holds': 'holds',
            '#h': h.holdId,
            '#av': 'available',
            '#c': h.category,
            '#cat': 'category',
            '#ver': 'version',
            ...(expiredBefore !== null ? { '#exp': 'expiresAtMs' } : {}),
          },
          ExpressionAttributeValues: { ':one': 1, ':c': h.category, ...(expiredBefore !== null ? { ':now': expiredBefore } : {}) },
        }),
      );
      return true;
    } catch (e) {
      if (isConditionFail(e)) return false; // someone else confirmed/released it first — fine
      throw e;
    }
  }

  async reclaimExpired(shelterId: string, now: Date): Promise<Hold[]> {
    const s = await this.getShelter(shelterId);
    if (!s) return [];
    const expired = Object.values(s.holds ?? {}).filter((h) => h.expiresAtMs < now.getTime());
    const results = await Promise.all(expired.map((h) => this.returnBed(shelterId, h, now.getTime())));
    return expired.filter((_, idx) => results[idx]);
  }

  /**
   * Optimistic concurrency (version check) because the bound depends on the number of holds.
   * Each round at least one contender wins, so N concurrent writers need at most N attempts; 10 attempts with
   * exponential backoff and full jitter covers realistic contention (a few caretakers updating one shelter).
   */
  async adjustAvailable(shelterId: string, category: BedCategory, delta: number, now: Date): Promise<Shelter | null> {
    const MAX_ATTEMPTS = 10;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const s = await this.getShelter(shelterId);
      if (!s) return null;
      const held = Object.values(s.holds ?? {}).filter((h) => h.category === category).length;
      const next = s.available[category] + delta;
      if (next < 0 || next + held > s.capacity[category]) return null;
      try {
        const res = await this.doc.send(
          new UpdateCommand({
            TableName: this.tables.shelters,
            Key: { shelterId },
            UpdateExpression: 'SET #av.#c = :next, #ver = #ver + :one, #upd = :now',
            ConditionExpression: '#ver = :expected',
            ExpressionAttributeNames: { '#av': 'available', '#c': category, '#ver': 'version', '#upd': 'updatedAt' },
            ExpressionAttributeValues: { ':next': next, ':one': 1, ':expected': s.version, ':now': now.toISOString() },
            ReturnValues: 'ALL_NEW',
          }),
        );
        return res.Attributes as Shelter;
      } catch (e) {
        if (!isConditionFail(e)) throw e;
        await new Promise((r) => setTimeout(r, Math.random() * Math.min(400, 10 * 2 ** attempt))); // full jitter
      }
    }
    throw new Error('adjustAvailable: too much contention, retry later');
  }

  // ---------- requests ----------
  async createRequest(r: RescueRequest) {
    try {
      await this.doc.send(
        new PutCommand({ TableName: this.tables.requests, Item: r, ConditionExpression: 'attribute_not_exists(requestId)' }),
      );
      return { request: r, replayed: false };
    } catch (e) {
      if (!isConditionFail(e)) throw e;
      const existing = await this.getRequest(r.requestId);
      return { request: existing!, replayed: true };
    }
  }

  async getRequest(id: string): Promise<RescueRequest | null> {
    const res = await this.doc.send(new GetCommand({ TableName: this.tables.requests, Key: { requestId: id }, ConsistentRead: true }));
    return (res.Item as RescueRequest) ?? null;
  }

  async listRequests(statuses?: RequestStatus[]): Promise<RescueRequest[]> {
    const out: RescueRequest[] = [];
    if (!statuses) {
      let ExclusiveStartKey: Record<string, unknown> | undefined;
      do {
        const res = await this.doc.send(new ScanCommand({ TableName: this.tables.requests, ExclusiveStartKey }));
        out.push(...((res.Items ?? []) as RescueRequest[]));
        ExclusiveStartKey = res.LastEvaluatedKey;
      } while (ExclusiveStartKey);
    } else {
      // GSI byStatus (PK status, SK createdAt): one Query per status, no table scan.
      await Promise.all(
        statuses.map(async (status) => {
          let ExclusiveStartKey: Record<string, unknown> | undefined;
          do {
            const res = await this.doc.send(
              new QueryCommand({
                TableName: this.tables.requests,
                IndexName: 'byStatus',
                KeyConditionExpression: '#s = :s',
                ExpressionAttributeNames: { '#s': 'status' },
                ExpressionAttributeValues: { ':s': status },
                ExclusiveStartKey,
              }),
            );
            out.push(...((res.Items ?? []) as RescueRequest[]));
            ExclusiveStartKey = res.LastEvaluatedKey;
          } while (ExclusiveStartKey);
        }),
      );
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async transitionRequest(id: string, expect: { status: RequestStatus[]; holdId?: string }, patch: Partial<RescueRequest>) {
    const names: Record<string, string> = { '#status': 'status' };
    const values: Record<string, unknown> = {};
    const sets: string[] = [];
    const removes: string[] = [];
    Object.entries(patch).forEach(([k, v], idx) => {
      names[`#f${idx}`] = k;
      if (v === undefined) removes.push(`#f${idx}`);
      else {
        values[`:v${idx}`] = v;
        sets.push(`#f${idx} = :v${idx}`);
      }
    });
    const statusPlaceholders = expect.status.map((s, idx) => {
      values[`:es${idx}`] = s;
      return `:es${idx}`;
    });
    let cond = `attribute_exists(requestId) AND #status IN (${statusPlaceholders.join(', ')})`;
    if (expect.holdId !== undefined) {
      names['#holdId'] = 'holdId';
      values[':eh'] = expect.holdId;
      cond += ' AND #holdId = :eh';
    }
    const expr = [sets.length ? `SET ${sets.join(', ')}` : '', removes.length ? `REMOVE ${removes.join(', ')}` : '']
      .filter(Boolean)
      .join(' ');
    try {
      const res = await this.doc.send(
        new UpdateCommand({
          TableName: this.tables.requests,
          Key: { requestId: id },
          UpdateExpression: expr,
          ConditionExpression: cond,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ReturnValues: 'ALL_NEW',
        }),
      );
      return res.Attributes as RescueRequest;
    } catch (e) {
      if (isConditionFail(e)) return null;
      throw e;
    }
  }

  async deleteAllRequests(): Promise<void> {
    const all = await this.listRequests();
    for (let i = 0; i < all.length; i += 25) {
      const chunk = all.slice(i, i + 25);
      await this.doc.send(
        new BatchWriteCommand({
          RequestItems: { [this.tables.requests]: chunk.map((r) => ({ DeleteRequest: { Key: { requestId: r.requestId } } })) },
        }),
      );
    }
  }

  // ---------- idempotent side effects + quotas (Events table, fixed partitions, TTL housekeeping) ----------
  async acquireLease(key: string, leaseSeconds: number, ttlSeconds: number, now: Date): Promise<LeaseResult> {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.tables.events,
          Item: {
            day: 'LEASE',
            sk: key,
            status: 'pending',
            leaseUntilMs: now.getTime() + leaseSeconds * 1000,
            expiresAt: Math.floor(now.getTime() / 1000) + ttlSeconds,
          },
          // New key, or a pending lease whose holder ran out of time (crashed between "claim" and "send").
          ConditionExpression: 'attribute_not_exists(sk) OR (#st = :pending AND leaseUntilMs < :now)',
          ExpressionAttributeNames: { '#st': 'status' },
          ExpressionAttributeValues: { ':pending': 'pending', ':now': now.getTime() },
        }),
      );
      return { status: 'acquired' };
    } catch (e) {
      if (!isConditionFail(e)) throw e;
      const res = await this.doc.send(new GetCommand({ TableName: this.tables.events, Key: { day: 'LEASE', sk: key }, ConsistentRead: true }));
      if (res.Item?.status === 'done') return { status: 'done' };
      return { status: 'busy', leaseUntilMs: Number(res.Item?.leaseUntilMs ?? now.getTime()) };
    }
  }

  async completeLease(key: string, _now: Date): Promise<void> {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tables.events,
        Key: { day: 'LEASE', sk: key },
        UpdateExpression: 'SET #st = :done',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: { ':done': 'done' },
      }),
    );
  }

  async releaseLease(key: string): Promise<void> {
    try {
      await this.doc.send(
        new DeleteCommand({
          TableName: this.tables.events,
          Key: { day: 'LEASE', sk: key },
          ConditionExpression: '#st = :pending',
          ExpressionAttributeNames: { '#st': 'status' },
          ExpressionAttributeValues: { ':pending': 'pending' },
        }),
      );
    } catch (e) {
      if (!isConditionFail(e)) throw e;
    }
  }

  async consumeQuota(name: string, limit: number, windowSeconds: number, now: Date) {
    const window = Math.floor(now.getTime() / 1000 / windowSeconds);
    try {
      const res = await this.doc.send(
        new UpdateCommand({
          TableName: this.tables.events,
          Key: { day: 'QUOTA', sk: `${name}#${window}` },
          UpdateExpression: 'SET used = if_not_exists(used, :zero) + :one, expiresAt = :ttl',
          ConditionExpression: 'attribute_not_exists(used) OR used < :limit',
          ExpressionAttributeValues: { ':zero': 0, ':one': 1, ':limit': limit, ':ttl': (window + 2) * windowSeconds },
          ReturnValues: 'UPDATED_NEW',
        }),
      );
      return { allowed: true, used: Number(res.Attributes?.used ?? 1) };
    } catch (e) {
      if (isConditionFail(e)) return { allowed: false, used: limit };
      throw e;
    }
  }

  // ---------- audit log ----------
  async appendEvent(e: AuditEvent): Promise<void> {
    const at = new Date(e.at);
    await this.doc.send(
      new PutCommand({
        TableName: this.tables.events,
        Item: {
          day: istNight(at),
          sk: `${e.at}#${Math.random().toString(36).slice(2, 8)}`,
          ...e,
          expiresAt: Math.floor(at.getTime() / 1000) + 30 * 24 * 3600, // DynamoDB TTL: housekeeping only
        },
      }),
    );
  }

  async recentEvents(limit: number, now: Date = new Date()): Promise<AuditEvent[]> {
    const res = await this.doc.send(
      new QueryCommand({
        TableName: this.tables.events,
        KeyConditionExpression: '#d = :d',
        ExpressionAttributeNames: { '#d': 'day' },
        ExpressionAttributeValues: { ':d': istNight(now) },
        ScanIndexForward: false,
        Limit: limit,
      }),
    );
    return (res.Items ?? []).map((i) => ({ at: i.at, type: i.type, requestId: i.requestId, shelterId: i.shelterId, detail: i.detail }));
  }
}
