import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { buildRouter, handle, type AppDeps } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MemoryStore } from '../src/store/memory.js';
import { fallbackWeather, parseOpenMeteo, getWeather, clearWeatherCache } from '../src/services/weather.js';
import { resetDemo } from '../src/services/demo.js';
import { startDynalite } from './helpers.js';
import type { Store } from '../src/store/types.js';

let clock = new Date('2026-12-16T18:00:00Z'); // 23:30 IST
const weather = { ...fallbackWeather(clock), temperatureC: 5, overnightMinC: 4, windKmh: 9 };

function makeApp(store: Store) {
  const deps: AppDeps = {
    store,
    config: { ...loadConfig({}), holdTtlSeconds: 600, bedrockModelId: null },
    now: () => clock,
    weather: async () => weather,
    voice: null,
  };
  const router = buildRouter(deps);
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const [p, qs] = path.split('?');
    const res = await handle(
      router,
      {
        method,
        path: p!,
        headers,
        query: Object.fromEntries(new URLSearchParams(qs ?? '')),
        body: body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body),
      },
      deps.config,
    );
    return res as { status: number; body: any; headers: Record<string, string> };
  };
  return { store, call };
}

const newReport = {
  category: 'men',
  location: { lat: 28.6681, lng: 77.2291 },
  landmark: 'Kashmere Gate ISBT',
  flags: { elderly: true, noBlanket: true },
};

const backends: [string, () => Promise<{ store: Store; close: () => Promise<void> }>][] = [
  ['MemoryStore', async () => ({ store: new MemoryStore(), close: async () => {} })],
  ['DynamoStore (dynalite)', startDynalite],
];

describe.each(backends)('HTTP API on %s', (_name, factory) => {
  let app: ReturnType<typeof makeApp>;
  let close: () => Promise<void>;
  let store: Store;
  beforeAll(async () => {
    ({ store, close } = await factory());
  });
  afterAll(async () => close());
  beforeEach(async () => {
    clock = new Date('2026-12-16T18:00:00Z');
    app = makeApp(store);
    await resetDemo(app.store, clock, weather);
  });

  it('rejects oversized families on manual and batch holds', async () => {
    const s = (await store.listShelters()).find(x => x.available.family > 0)!;
    await store.putShelter({ ...s, familyRoomMaxPeople: 4 });
    const shelterId = s.shelterId;
    const requestId = (await app.call('POST', '/requests', {...newReport, category:'family', groupSize:9})).body.requestId;
    expect((await app.call('POST', '/requests/'+requestId+'/hold', {shelterId})).body.error.code).toBe('INCOMPATIBLE');
    const plan = await app.call('POST','/allocations/commit',{planId:'test-plan',assignments:[{requestId,shelterId}]});
    expect(plan.body.held).toBe(0);
    expect((await store.getShelter(shelterId))?.available.family).toBe(s.available.family);
  });

  it('rejects a group on one individual bed', async () => {
    expect((await app.call('POST','/requests',{...newReport,groupSize:3})).status).toBe(400);
  });

  it('binds active replays to the same report and shelter', async () => {
    const [a,b] = (await store.listShelters()).filter(s=>s.available.men>0);
    const create = async () => (await app.call('POST','/requests',newReport)).body.requestId;
    const x = await create(), y = await create();
    const hold = (id:string,shelterId:string) => app.call('POST','/requests/'+id+'/hold',{shelterId},{'idempotency-key':'shared-test'});
    expect((await hold(x,a!.shelterId)).status).toBe(201);
    expect((await hold(x,a!.shelterId)).status).toBe(200);
    expect((await hold(y,a!.shelterId)).body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect((await hold(x,b!.shelterId)).status).toBe(409);
    expect((await store.getRequest(y))?.status).toBe('open');
  });

  it('health, 404 and 405', async () => {
    expect((await app.call('GET', '/health')).status).toBe(200);
    expect((await app.call('GET', '/nope')).body.error.code).toBe('NOT_FOUND');
    expect((await app.call('DELETE', '/health')).status).toBe(405);
  });

  it('validates input with field-level errors', async () => {
    const bad = await app.call('POST', '/requests', { category: 'aliens', location: { lat: 200, lng: 0 } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
    expect(bad.body.error.details.map((d: any) => d.path)).toEqual(expect.arrayContaining(['category', 'location.lat']));
    expect((await app.call('POST', '/requests', '{not json')).body.error.code).toBe('INVALID_JSON');
    expect((await app.call('POST', '/requests', { ...newReport, sneaky: 1 })).status).toBe(400); // strict schema
    expect((await app.call('POST', '/requests', 'x'.repeat(70_000))).status).toBe(413);
  });

  it('POST /requests is idempotent on Idempotency-Key and scores risk', async () => {
    const h = { 'idempotency-key': 'field-team-7-report-42' };
    const a = await app.call('POST', '/requests', newReport, h);
    const b = await app.call('POST', '/requests', newReport, h);
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.headers['Idempotent-Replayed']).toBe('true');
    expect(a.body.requestId).toBe(b.body.requestId);
    expect(a.body.risk.score).toBeGreaterThan(50);
    expect(a.body.risk.factors.length).toBeGreaterThan(2);
  });

  it('lists open requests highest risk first', async () => {
    const res = await app.call('GET', '/requests?status=open');
    const scores = res.body.requests.map((r: any) => r.risk.score);
    expect(scores.length).toBeGreaterThan(20);
    expect([...scores].sort((a: number, b: number) => b - a)).toEqual(scores);
    expect((await app.call('GET', '/requests?status=bogus')).status).toBe(400);
  });

  it('two dispatchers racing for the last bed: one HELD, one NO_BEDS; invariant holds', async () => {
    // Make DL001 have exactly one free men's bed.
    const s = (await app.call('GET', '/shelters/DL001')).body;
    await app.call('POST', '/shelters/DL001/adjust', { category: 'men', delta: 1 - s.available.men });
    const men = (await app.call('GET', '/requests?status=open')).body.requests.filter((r: any) => r.category === 'men');
    const [a, b] = await Promise.all([
      app.call('POST', `/requests/${men[0].requestId}/hold`, { shelterId: 'DL001' }),
      app.call('POST', `/requests/${men[1].requestId}/hold`, { shelterId: 'DL001' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect([a, b].find((x) => x.status === 409)!.body.error.code).toBe('NO_BEDS');
    const after = (await app.call('GET', '/shelters/DL001')).body;
    expect(after.available.men).toBe(0);
    expect(Object.keys(after.holds)).toHaveLength(1);
  });

  it('same request held twice concurrently at two shelters: compensation frees the losing bed', async () => {
    const r = (await app.call('GET', '/requests?status=open')).body.requests.find((x: any) => x.category === 'men' && !x.flags.wheelchair);
    const before = (await app.call('GET', '/stats')).body.beds.men.free;
    const [a, b] = await Promise.all([
      app.call('POST', `/requests/${r.requestId}/hold`, { shelterId: 'DL008' }),
      app.call('POST', `/requests/${r.requestId}/hold`, { shelterId: 'DL022' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const stats = (await app.call('GET', '/stats')).body;
    expect(stats.beds.men.free).toBe(before - 1);
    expect(stats.beds.men.held).toBe(1);
  });

  it('full lifecycle: hold → arrive (sheltered), and hold → release (bed returned)', async () => {
    const reqs = (await app.call('GET', '/requests?status=open')).body.requests.filter((r: any) => r.category === 'men' && !r.flags.wheelchair);
    const h = await app.call('POST', `/requests/${reqs[0].requestId}/hold`, { shelterId: 'DL008' }, { 'idempotency-key': 'k1-abcdefgh' });
    expect(h.status).toBe(201);
    const replay = await app.call('POST', `/requests/${reqs[0].requestId}/hold`, { shelterId: 'DL008' }, { 'idempotency-key': 'k1-abcdefgh' });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const arrived = await app.call('POST', `/requests/${reqs[0].requestId}/arrive`);
    expect(arrived.body.status).toBe('sheltered');
    expect((await app.call('POST', `/requests/${reqs[0].requestId}/arrive`)).status).toBe(200); // idempotent

    const freeBefore = (await app.call('GET', '/shelters/DL008')).body.available.men;
    await app.call('POST', `/requests/${reqs[1].requestId}/hold`, { shelterId: 'DL008' });
    const rel = await app.call('POST', `/requests/${reqs[1].requestId}/release`);
    expect(rel.body.status).toBe('open');
    expect(rel.body.holdId).toBeUndefined();
    expect((await app.call('GET', '/shelters/DL008')).body.available.men).toBe(freeBefore);
    expect((await app.call('POST', `/requests/${reqs[1].requestId}/release`)).status).toBe(200); // already open → no-op
  });

  it('hold expiry: sweeper reopens the request and returns the bed; late arrive gets HOLD_LOST', async () => {
    const r = (await app.call('GET', '/requests?status=open')).body.requests.find((x: any) => x.category === 'men' && !x.flags.wheelchair);
    const free0 = (await app.call('GET', '/shelters/DL008')).body.available.men;
    await app.call('POST', `/requests/${r.requestId}/hold`, { shelterId: 'DL008' });
    clock = new Date(clock.getTime() + 11 * 60_000);
    expect((await app.call('POST', '/sweep')).body.reclaimed).toBe(1);
    expect((await app.call('GET', `/requests/${r.requestId}`)).body.status).toBe('open');
    expect((await app.call('GET', '/shelters/DL008')).body.available.men).toBe(free0);
    expect((await app.call('POST', `/requests/${r.requestId}/arrive`)).body.error.code).toBe('NOT_HELD');
  });

  it('wheelchair users cannot be sent to an inaccessible shelter', async () => {
    const wc = (await app.call('GET', '/requests?status=open')).body.requests.find((x: any) => x.flags.wheelchair);
    expect(wc).toBeTruthy();
    const res = await app.call('POST', `/requests/${wc.requestId}/hold`, { shelterId: 'DL002' }); // not accessible
    expect(res.body.error.code).toBe('INCOMPATIBLE');
  });

  it('plan → commit: optimiser beats or ties greedy, commit holds beds, replays are idempotent, stale plans conflict', async () => {
    const plan = (await app.call('POST', '/allocations/plan', {})).body;
    expect(plan.optimal.metrics.riskServed).toBeGreaterThanOrEqual(plan.greedy.metrics.riskServed);
    expect(plan.optimal.metrics.servedCritical).toBeGreaterThanOrEqual(plan.greedy.metrics.servedCritical);
    const assignments = plan.optimal.assignments.map((a: any) => ({ requestId: a.requestId, shelterId: a.shelterId }));
    const c1 = (await app.call('POST', '/allocations/commit', { planId: plan.planId, assignments })).body;
    expect(c1.held).toBe(assignments.length);
    const c2 = (await app.call('POST', '/allocations/commit', { planId: plan.planId, assignments })).body;
    expect(c2.outcomes.every((o: any) => o.status === 'HELD' && o.replayed)).toBe(true);
    // A different (stale) plan over the same requests must not double-book.
    const c3 = (await app.call('POST', '/allocations/commit', { planId: 'P-stale-plan', assignments })).body;
    expect(c3.held).toBe(0);
    expect(c3.outcomes.every((o: any) => o.status === 'REQUEST_NOT_OPEN')).toBe(true);
    const stats = (await app.call('GET', '/stats')).body;
    expect(stats.requests.held).toBe(assignments.length);
    const dup = await app.call('POST', '/allocations/commit', { planId: 'P-dup1', assignments: [assignments[0], assignments[0]] });
    expect(dup.body.error.code).toBe('DUPLICATE_REQUEST');
  });

  it('surge night: first come leaves critical people out, the optimiser shelters all of them', async () => {
    const plan = (await app.call('POST', '/allocations/plan', {})).body;
    const o = plan.optimal.metrics;
    const g = plan.greedy.metrics;
    expect(o.requests).toBeGreaterThan(o.served); // more people than beds
    expect(o.servedCritical).toBe(o.criticalTotal);
    expect(g.servedCritical).toBeLessThan(g.criticalTotal);
    expect(o.servedHighRisk).toBeGreaterThanOrEqual(g.servedHighRisk);
  });

  it('calm scenario reset and what-if shelter closure', async () => {
    const calm = (await app.call('POST', '/demo/reset', { scenario: 'calm' })).body;
    expect(calm).toMatchObject({ scenario: 'calm', shelters: 30 });
    expect((await app.call('POST', '/demo/reset', { scenario: 'blizzard' })).status).toBe(400);
    const base = (await app.call('POST', '/allocations/plan', {})).body;
    const busiest = Object.entries(
      base.optimal.assignments.reduce((m: Record<string, number>, a: any) => ((m[a.shelterId] = (m[a.shelterId] ?? 0) + 1), m), {}),
    ).sort((a: any, b: any) => b[1] - a[1])[0]![0];
    const wi = (await app.call('POST', '/allocations/plan', { closedShelterIds: [busiest] })).body.whatIf;
    expect(wi.closedShelterIds).toEqual([busiest]);
    expect(wi.plan.assignments.some((a: any) => a.shelterId === busiest)).toBe(false);
    expect(wi.bumped.length + wi.moved.length).toBeGreaterThan(0);
  });

  it('intake parse falls back to rules without Bedrock and returns a risk preview', async () => {
    const res = await app.call('POST', '/intake/parse', { text: 'Buzurg aadmi 70 saal, Yamuna Pushta ke paas, bheeg gaya, kambal nahi' });
    expect(res.body.parser).toBe('rules');
    expect(res.body.flags).toMatchObject({ elderly: true, wetClothing: true, noBlanket: true });
    expect(res.body.risk.band).toBe('CRITICAL');
  });

  it('race sandbox: 30 parallel direct holds on 5 beds → 5 created, 25 NO_BEDS', async () => {
    const { shelterId } = (await app.call('POST', '/demo/race', { beds: 5 })).body;
    const res = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        app.call('POST', `/shelters/${shelterId}/holds`, { category: 'men', requestId: `race-${i}`, idempotencyKey: `race-${i}` }),
      ),
    );
    expect(res.filter((r) => r.status === 201)).toHaveLength(5);
    expect(res.filter((r) => r.status === 409 && r.body.error.code === 'NO_BEDS')).toHaveLength(25);
    expect((await app.call('POST', '/shelters/DL001/holds', { category: 'men', requestId: 'x', idempotencyKey: 'x' })).status).toBe(403);
    expect((await app.call('GET', '/shelters')).body.shelters.some((s: any) => s.shelterId === shelterId)).toBe(false);
    expect((await app.call('DELETE', `/demo/race/${shelterId}`)).status).toBe(200);
  });

  it('decline releases any hold and records an event', async () => {
    const r = (await app.call('GET', '/requests?status=open')).body.requests.find((x: any) => x.category === 'men' && !x.flags.wheelchair);
    await app.call('POST', `/requests/${r.requestId}/hold`, { shelterId: 'DL008' });
    const d = await app.call('POST', `/requests/${r.requestId}/decline`);
    expect(d.body.status).toBe('declined');
    expect((await app.call('GET', '/stats')).body.beds.men.held).toBe(0);
    const ev = (await app.call('GET', '/events?limit=100')).body.events;
    expect(ev.some((e: any) => e.type === 'DECLINED' && e.requestId === r.requestId)).toBe(true);
    expect((await app.call('POST', `/requests/${r.requestId}/hold`, { shelterId: 'DL008' })).body.error.code).toBe('REQUEST_NOT_OPEN');
  });
});

describe('weather service', () => {
  const sample = {
    current: { temperature_2m: 6.2, wind_speed_10m: 11, relative_humidity_2m: 88 },
    hourly: {
      time: ['2026-12-16T23:00', '2026-12-17T00:00', '2026-12-17T03:00', '2026-12-17T06:00', '2026-12-17T09:00'],
      temperature_2m: [6.2, 5.4, 4.1, 3.8, 9.0],
    },
    daily: { sunrise: ['2026-12-16T07:08', '2026-12-17T07:09'] },
  };
  const now = new Date('2026-12-16T23:30:00+05:30');

  it('parses current conditions, next sunrise and overnight minimum', () => {
    const w = parseOpenMeteo(sample, now);
    expect(w).toMatchObject({ temperatureC: 6.2, windKmh: 11, overnightMinC: 3.8, source: 'open-meteo' });
    expect(new Date(w.sunrise).toISOString()).toBe(new Date('2026-12-17T07:09:00+05:30').toISOString());
  });

  it('retries, then caches, then falls back when the network fails', async () => {
    clearWeatherCache();
    let calls = 0;
    const flaky = async () => {
      calls++;
      if (calls === 1) throw new Error('ECONNRESET');
      return { ok: true, status: 200, json: async () => sample };
    };
    expect((await getWeather(28.6, 77.2, now, flaky)).source).toBe('open-meteo');
    expect(calls).toBe(2);
    expect((await getWeather(28.6, 77.2, now, flaky)).source).toBe('cache');
    clearWeatherCache();
    const down = async () => ({ ok: false, status: 503, json: async () => ({}) });
    expect((await getWeather(28.6, 77.2, now, down)).source).toBe('fallback');
    expect(() => parseOpenMeteo({}, now)).toThrow();
  });
});

describe('Lambda adapter', () => {
  it('maps an API Gateway v2 event through the router', async () => {
    delete process.env.SHELTERS_TABLE;
    const { api } = await import('../src/lambda.js');
    const event = {
      rawPath: '/health',
      headers: { Origin: 'https://example.com' },
      requestContext: { stage: '$default', http: { method: 'GET', sourceIp: '1.2.3.4' } },
      isBase64Encoded: false,
    } as unknown as APIGatewayProxyEventV2;
    const res = (await api(event)) as { statusCode: number; body: string; headers: Record<string, string> };
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).ok).toBe(true);
    expect(res.headers['content-type']).toBe('application/json');
    expect(res.headers['x-alaav-runtime']).toBe('aws-lambda');
  });
});

describe('demo clock', () => {
  it('pins to ALAAV_NOW and keeps ticking; ignores garbage', async () => {
    const { demoClock } = await import('../src/app.js');
    const c = demoClock({ ALAAV_NOW: '2026-12-16T23:30:00+05:30' });
    const t = c().getTime();
    expect(Math.abs(t - new Date('2026-12-16T18:00:00Z').getTime())).toBeLessThan(1000);
    expect(Math.abs(demoClock({ ALAAV_NOW: 'nope' })().getTime() - Date.now())).toBeLessThan(1000);
  });
});

describe('config', () => {
  it('uses live weather unless WEATHER_OFFLINE=true (a test-only switch the SAM template never sets)', () => {
    expect(loadConfig({}).weatherOffline).toBe(false);
    expect(loadConfig({ WEATHER_OFFLINE: 'false' }).weatherOffline).toBe(false);
    expect(loadConfig({ WEATHER_OFFLINE: 'true' }).weatherOffline).toBe(true);
  });
});
