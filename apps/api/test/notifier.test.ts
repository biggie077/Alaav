import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { marshall } from '@aws-sdk/util-dynamodb';
import { assessRisk, EMPTY_FLAGS, type RescueRequest } from '@alaav/core';
import { MemoryStore } from '../src/store/memory.js';
import type { Store } from '../src/store/types.js';
import { caretakerMessage, handleStreamRecords, type CaretakerMessage, type StreamRecord } from '../src/services/notifier.js';
import { fallbackWeather } from '../src/services/weather.js';
import { shelter, startDynalite } from './helpers.js';

const NOW = new Date('2026-12-16T18:00:00Z');
const flags = { ...EMPTY_FLAGS, elderly: true, wetClothing: true };
const open: RescueRequest = {
  requestId: 'R1', createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), status: 'open', category: 'men', groupSize: 1,
  approxAge: 74, location: { lat: 28.6681, lng: 77.2291 }, landmark: 'Kashmere Gate ISBT', notes: '', flags,
  risk: assessRisk(flags, fallbackWeather(NOW), NOW), reportedBy: 't',
};
const held: RescueRequest = { ...open, status: 'held', shelterId: 'S1', holdId: 'H-abc', holdExpiresAt: '2026-12-16T18:10:00Z' };
const rec = (seq: string, oldImg: RescueRequest, newImg: RescueRequest, eventName = 'MODIFY'): StreamRecord => ({
  eventName,
  dynamodb: { SequenceNumber: seq, OldImage: marshall(oldImg, { removeUndefinedValues: true }) as never, NewImage: marshall(newImg, { removeUndefinedValues: true }) as never },
});

const backends: [string, () => Promise<{ store: Store; close: () => Promise<void> }>][] = [
  ['MemoryStore', async () => ({ store: new MemoryStore(), close: async () => {} })],
  ['DynamoStore (dynalite)', startDynalite],
];

describe.each(backends)('notifier on %s', (_n, factory) => {
  let store: Store;
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ store, close } = await factory());
    await store.putShelter({ ...shelter('S1', 5), name: 'Rain Basera – Kashmere Gate ISBT', location: { lat: 28.6676, lng: 77.228 } });
  });
  afterAll(async () => close());

  it('notifies once for open → held, even when the stream redelivers the record', async () => {
    const sent: CaretakerMessage[] = [];
    const publish = async (m: CaretakerMessage) => void sent.push(m);
    const r1 = await handleStreamRecords([rec('1', open, held), rec('2', open, held)], store, publish, clockAt(NOW));
    const r2 = await handleStreamRecords([rec('1', open, held)], store, publish, clockAt(NOW)); // Lambda retry of the batch
    expect(sent).toHaveLength(1);
    expect(r1.batchItemFailures).toEqual([]);
    expect(r2.sent).toBe(0);
    expect(sent[0]!.shelterId).toBe('S1');
    expect(sent[0]!.subject).toMatch(/Kashmere Gate ISBT/);
    expect(sent[0]!.body).toMatch(/elderly, wet clothes/);
    expect(sent[0]!.body).toMatch(/expires at 23:40 IST/);
  });

  it('ignores other transitions and inserts', async () => {
    const sent: CaretakerMessage[] = [];
    const r = await handleStreamRecords(
      [rec('3', held, { ...held, status: 'sheltered' }), rec('4', open, open, 'INSERT'), rec('5', held, { ...open })],
      store,
      async (m) => void sent.push(m),
      clockAt(NOW),
    );
    expect(sent).toHaveLength(0);
    expect(r.batchItemFailures).toEqual([]);
  });

  it('reports only the failed record for retry and releases its claim so the retry can send', async () => {
    const other = { ...held, requestId: 'R2', holdId: 'H-def' };
    const third = { ...held, requestId: 'R3', holdId: 'H-ghi' };
    let fail = true;
    const sent: string[] = [];
    const flaky = async (m: CaretakerMessage) => {
      if (fail && m.body.includes('H-def')) throw new Error('SNS throttled');
      sent.push(m.body);
    };
    const r = await handleStreamRecords([rec('10', open, other), rec('11', open, third)], store, flaky, clockAt(NOW));
    expect(r.batchItemFailures).toEqual([{ itemIdentifier: '10' }]);
    expect(sent).toHaveLength(1);
    fail = false;
    const retry = await handleStreamRecords([rec('10', open, other)], store, flaky, clockAt(NOW));
    expect(retry.batchItemFailures).toEqual([]);
    expect(sent).toHaveLength(2);
  });
});

function clockAt(start: Date) {
  // Fake time: sleep() advances the clock instead of waiting.
  let t = start.getTime();
  return { clock: () => new Date(t), sleep: async (ms: number) => void (t += ms), leaseSeconds: 20, advance: (ms: number) => void (t += ms) };
}

describe.each(backends)('notifier crash recovery and caps on %s', (_n, factory) => {
  let store: Store;
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ store, close } = await factory());
    await store.putShelter({ ...shelter('S1', 5), name: 'Rain Basera – Kashmere Gate ISBT', location: { lat: 28.6676, lng: 77.228 } });
  });
  afterAll(async () => close());

  it('a crash after taking the lease but before sending does not lose the email', async () => {
    const h = { ...held, requestId: 'C1', holdId: 'H-crash' };
    const c = clockAt(NOW);
    // Simulate the crashed invocation: lease taken, never completed or released.
    expect((await store.acquireLease('notify#S1#C1#H-crash', 20, 3600, c.clock())).status).toBe('acquired');
    const sent: string[] = [];
    c.advance(2_000); // the retry arrives 2 s later, while the dead lease is still "valid"
    const r = await handleStreamRecords([rec('20', open, h)], store, async (m) => void sent.push(m.body), c);
    expect(r.batchItemFailures).toEqual([]);
    expect(sent).toHaveLength(1); // waited out the lease (fake sleep), took it over, sent
    const again = await handleStreamRecords([rec('20', open, h)], store, async (m) => void sent.push(m.body), c);
    expect(again.sent).toBe(0); // done → no duplicate
  });

  it('caps caretaker emails per hour and records the skip', async () => {
    const sent: string[] = [];
    const c = { ...clockAt(new Date('2026-12-16T20:00:00Z')), hourlyLimit: 2 };
    const recs = [1, 2, 3].map((i) => rec(`3${i}`, open, { ...held, requestId: `Q${i}`, holdId: `H-q${i}` }));
    const r = await handleStreamRecords(recs, store, async (m) => void sent.push(m.body), c);
    expect(sent).toHaveLength(2);
    expect(r.batchItemFailures).toEqual([]);
    const ev = await store.recentEvents(100, new Date('2026-12-16T20:00:00Z'));
    expect(ev.some((e) => e.type === 'CARETAKER_NOT_NOTIFIED')).toBe(true);
  });
});

describe.each(backends)('quota and lease primitives on %s', (_n, factory) => {
  let store: Store;
  let close: () => Promise<void>;
  beforeAll(async () => ({ store, close } = await factory()));
  afterAll(async () => close());

  it('consumeQuota is atomic under concurrency and resets per window', async () => {
    const t = new Date('2026-12-16T18:00:00Z');
    const res = await Promise.all(Array.from({ length: 25 }, () => store.consumeQuota('bedrock', 10, 3600, t)));
    expect(res.filter((r) => r.allowed)).toHaveLength(10);
    expect((await store.consumeQuota('bedrock', 10, 3600, new Date(t.getTime() + 3_600_000))).allowed).toBe(true);
  });

  it('only one of many concurrent workers gets a lease; done is final', async () => {
    const t = new Date('2026-12-16T18:00:00Z');
    const res = await Promise.all(Array.from({ length: 10 }, () => store.acquireLease('L1', 20, 3600, t)));
    expect(res.filter((r) => r.status === 'acquired')).toHaveLength(1);
    await store.completeLease('L1', t);
    expect((await store.acquireLease('L1', 20, 3600, new Date(t.getTime() + 60_000))).status).toBe('done');
  });
});

describe('caretakerMessage', () => {
  it('describes a family without inventing details', () => {
    const fam = { ...held, category: 'family' as const, groupSize: 4, approxAge: undefined, flags: EMPTY_FLAGS, landmark: '' };
    const m = caretakerMessage(fam, 'Rain Basera – Sarai Kale Khan (Family)', 12.4);
    expect(m.subject.length).toBeLessThan(100);
    expect(m.body).toMatch(/family unit/);
    expect(m.body).toMatch(/No special needs reported/);
    expect(m.body).toMatch(/about 12 min/);
  });
});
