import { unmarshall } from '@aws-sdk/util-dynamodb';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { travelMinutes, type RescueRequest } from '@alaav/core';
import { log, metric } from '../logger.js';
import type { Store } from '../store/types.js';

export interface StreamRecord {
  eventID?: string;
  eventName?: 'INSERT' | 'MODIFY' | 'REMOVE' | string;
  dynamodb?: {
    SequenceNumber?: string;
    NewImage?: Record<string, AttributeValue>;
    OldImage?: Record<string, AttributeValue>;
  };
}

export interface CaretakerMessage {
  shelterId: string;
  subject: string;
  body: string;
}

export type Publisher = (m: CaretakerMessage) => Promise<void>;

const FLAG_TEXT: Record<string, string> = {
  elderly: 'elderly',
  child: 'child in group',
  medical: 'needs medical attention',
  wetClothing: 'wet clothes',
  noBlanket: 'no blanket',
  intoxicated: 'intoxicated',
  pregnant: 'pregnant',
  wheelchair: 'wheelchair user',
};

const istClock = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Kolkata' });

export function caretakerMessage(r: RescueRequest, shelterName: string, etaMinutes: number): CaretakerMessage {
  const who = r.category === 'family' ? `family of ${r.groupSize}` : r.category === 'women' ? 'woman' : 'man';
  const age = r.approxAge ? `, about ${r.approxAge}` : '';
  const needs = Object.entries(r.flags)
    .filter(([, v]) => v)
    .map(([k]) => FLAG_TEXT[k])
    .join(', ');
  const place = shelterName.replace(/^Rain Basera – /, '');
  return {
    shelterId: r.shelterId!,
    // SNS email subjects: ASCII-safe, <100 chars.
    subject: `Alaav: bed held at ${place} for ${who} (risk ${r.risk.score})`.slice(0, 99),
    body: [
      `A ${r.category === 'family' ? 'family unit' : `${r.category}'s bed`} is being held at ${shelterName}.`,
      ``,
      `Who: ${who}${age}. Cold risk ${r.risk.score} (${r.risk.band.toLowerCase()}).`,
      needs ? `Needs: ${needs}.` : `No special needs reported.`,
      `From: ${r.landmark || 'pinned location'}. Van ETA about ${Math.round(etaMinutes)} min.`,
      `Hold expires at ${r.holdExpiresAt ? istClock(r.holdExpiresAt) : '?'} IST unless they arrive. Please keep the bed and a blanket ready.`,
      ``,
      `Ref ${r.requestId}, hold ${r.holdId}`,
    ].join('\n'),
  };
}

export interface NotifierOptions {
  clock?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Longer than one publish attempt can take (SDK: 3 tries × 5 s timeout), shorter than the Lambda timeout. */
  leaseSeconds?: number;
  hourlyLimit?: number;
}

/**
 * DynamoDB Streams consumer: when a request goes open → held, tell that shelter's caretaker.
 *
 * Delivery semantics: Streams and Lambda retries are at-least-once, and exactly-once email is impossible
 * (the process can die after SNS accepts the message but before we record it). We choose
 * **at-least-once with deduplication**:
 *   1. acquire a lease on notify#<holdId> (conditional put; a pending lease past its deadline can be taken over)
 *   2. publish to SNS
 *   3. mark the lease done
 * A crash between 1 and 2 → the lease expires and a retry sends (no lost email).
 * A crash between 2 and 3 → a retry after expiry sends again (a rare duplicate, which is the safe failure for this message).
 * Duplicate stream records after 3 → "done" → skipped.
 * A publish error releases the lease and reports only that record in batchItemFailures; after 3 tries → SQS DLQ.
 */
export async function handleStreamRecords(records: StreamRecord[], store: Store, publish: Publisher, opts: NotifierOptions = {}) {
  const clock = opts.clock ?? (() => new Date());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const leaseSeconds = opts.leaseSeconds ?? 20;
  const hourlyLimit = opts.hourlyLimit ?? Number(process.env.NOTIFY_HOURLY_LIMIT ?? 60);
  const failures: { itemIdentifier: string }[] = [];
  let sent = 0;
  for (const rec of records) {
    const id = rec.dynamodb?.SequenceNumber ?? rec.eventID ?? '';
    try {
      if (rec.eventName !== 'MODIFY' || !rec.dynamodb?.NewImage || !rec.dynamodb.OldImage) continue;
      const next = unmarshall(rec.dynamodb.NewImage) as RescueRequest;
      const prev = unmarshall(rec.dynamodb.OldImage) as RescueRequest;
      if (!(prev.status === 'open' && next.status === 'held' && next.holdId && next.shelterId)) continue;

      const key = `notify#${next.shelterId}#${next.requestId}#${next.holdId}`;
      let lease = await store.acquireLease(key, leaseSeconds, 2 * 24 * 3600, clock());
      if (lease.status === 'busy') {
        // Records for one item arrive on one shard in order, so a live competitor is unlikely: this is
        // almost always a crashed earlier attempt. Wait out its lease once, then take over.
        await sleep(Math.min(leaseSeconds * 1000, Math.max(0, lease.leaseUntilMs - clock().getTime()) + 100));
        lease = await store.acquireLease(key, leaseSeconds, 2 * 24 * 3600, clock());
      }
      if (lease.status === 'done') {
        metric('CaretakerNotifyDuplicateSkipped', 1);
        continue;
      }
      if (lease.status === 'busy') throw new Error(`lease for ${key} still held`);

      const quota = await store.consumeQuota('notify', hourlyLimit, 3600, clock());
      if (!quota.allowed) {
        // Cost and abuse guard: a public demo must not let a script flood caretakers' inboxes.
        await store.completeLease(key, clock());
        metric('CaretakerNotifySuppressed', 1);
        await store.appendEvent({
          at: clock().toISOString(), type: 'CARETAKER_NOT_NOTIFIED', requestId: next.requestId, shelterId: next.shelterId,
          detail: `Caretaker email skipped: hourly cap of ${hourlyLimit} reached`,
        });
        continue;
      }
      try {
        const shelter = await store.getShelter(next.shelterId);
        const eta = shelter ? travelMinutes(next.location, shelter.location) : 0;
        await publish(caretakerMessage(next, shelter?.name ?? next.shelterId, eta));
      } catch (e) {
        await store.releaseLease(key);
        throw e;
      }
      await store.completeLease(key, clock());
      sent++;
      metric('CaretakerNotified', 1);
      await store.appendEvent({
        at: clock().toISOString(),
        type: 'CARETAKER_NOTIFIED',
        requestId: next.requestId,
        shelterId: next.shelterId,
        detail: 'Shelter caretaker notified of incoming arrival',
      });
    } catch (e) {
      log('error', 'notify failed', { record: id, error: String(e) });
      failures.push({ itemIdentifier: id });
    }
  }
  return { batchItemFailures: failures, sent };
}
