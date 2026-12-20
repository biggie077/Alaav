import { DynamoStore } from './store/dynamo.js';
import { MemoryStore } from './store/memory.js';
import type { Store } from './store/types.js';

export interface Config {
  holdTtlSeconds: number;
  bedrockModelId: string | null;
  bedrockRegion: string;
  weatherLat: number;
  weatherLng: number;
  allowedOrigin: string;
  demoMode: boolean;
  /** Cost guards for public, unauthenticated routes (per hour, shared across all Lambda instances). */
  bedrockHourlyLimit: number;
  voiceHourlyLimit: number;
  /** Skip Open-Meteo and use the labelled cold-night fallback. For reproducible tests only; never set in AWS. */
  weatherOffline: boolean;
}

export function loadConfig(env = process.env): Config {
  return {
    holdTtlSeconds: Number(env.HOLD_TTL_SECONDS ?? 600),
    bedrockModelId: env.BEDROCK_MODEL_ID ? env.BEDROCK_MODEL_ID : null,
    bedrockRegion: env.BEDROCK_REGION ?? env.AWS_REGION ?? 'ap-southeast-2',
    weatherLat: Number(env.WEATHER_LAT ?? 28.6139),
    weatherLng: Number(env.WEATHER_LNG ?? 77.209),
    allowedOrigin: env.ALLOWED_ORIGIN ?? '*',
    demoMode: (env.DEMO_MODE ?? 'true') === 'true',
    bedrockHourlyLimit: Number(env.BEDROCK_HOURLY_LIMIT ?? 120),
    voiceHourlyLimit: Number(env.VOICE_HOURLY_LIMIT ?? 20),
    weatherOffline: env.WEATHER_OFFLINE === 'true',
  };
}

let store: Store | null = null;

/** DynamoDB when table names are configured (Lambda), otherwise an in-memory store (local dev/tests). */
export function getStore(env = process.env): Store {
  if (store) return store;
  if (env.SHELTERS_TABLE && env.REQUESTS_TABLE && env.EVENTS_TABLE) {
    store = new DynamoStore(
      { shelters: env.SHELTERS_TABLE, requests: env.REQUESTS_TABLE, events: env.EVENTS_TABLE },
      env.DYNAMODB_ENDPOINT ? { endpoint: env.DYNAMODB_ENDPOINT } : {},
    );
  } else {
    store = new MemoryStore();
  }
  return store;
}

export function setStoreForTests(s: Store | null) {
  store = s;
}
