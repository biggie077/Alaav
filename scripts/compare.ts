// Offline, deterministic comparison. Only arrival timestamps change for priority greedy.
import { allocateGreedy, allocateOptimal } from '@alaav/core';
import { demoRequests, demoShelters } from '../apps/api/src/services/demo.js';
import { fallbackWeather } from '../apps/api/src/services/weather.js';

const now = new Date('2026-12-20T23:30:00+05:30');
const reports = demoRequests(now, fallbackWeather(now));
const shelters = demoShelters(now);
const ordered = [...reports].sort((a,b) => b.risk.score - a.risk.score ||
  a.createdAt.localeCompare(b.createdAt) || a.requestId.localeCompare(b.requestId));
const priority = ordered.map((r,i) => ({...r, createdAt: new Date(i).toISOString()}));
console.log('SIMULATION • Delhi 23:30 IST • 5°C low • 8 km/h wind • illustrative data');
console.table(Object.entries({
  FCFS: allocateGreedy(reports, shelters),
  'Risk-first nearest': allocateGreedy(priority, shelters),
  Alaav: allocateOptimal(reports, shelters),
}).map(([method,{metrics:m}]) => ({
  method, reportsPlaced:m.served, peoplePlaced:m.peopleServed,
  criticalOutside:m.criticalPeopleTotal-m.criticalPeopleServed,
  highOrCriticalOutside:m.highRiskPeopleTotal-m.highRiskPeopleServed,
  medicalAtDesk:m.medicalAtDesk, estimatedMinutes:m.totalTravelMinutes,
})));
