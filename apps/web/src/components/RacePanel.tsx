import { useState } from 'react';
import { api } from '../api';

interface Result {
  beds: number;
  attempts: number;
  won: number;
  rejected: number;
  other: number;
  availableAfter: number;
  holdsAfter: number;
  ms: number;
}

/**
 * Fires N simultaneous hold requests from this browser at a sandbox shelter with B beds.
 * Each request is a separate HTTPS call, so on AWS they land on parallel Lambda instances that all race
 * the same DynamoDB item. The invariant to check: exactly B succeed and available never goes negative.
 */
export function RacePanel({ onError }: { onError: (m: string) => void }) {
  const [beds, setBeds] = useState(5);
  const [attempts, setAttempts] = useState(50);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  const run = async () => {
    setRunning(true);
    setResult(null);
    try {
      const { shelterId } = await api.raceSetup(beds);
      const t0 = performance.now();
      const res = await Promise.all(Array.from({ length: attempts }, (_, i) => api.raceHold(shelterId, i).then((r) => r.status).catch(() => 0)));
      const ms = Math.round(performance.now() - t0);
      const s = await api.shelter(shelterId);
      await api.raceCleanup(shelterId);
      setResult({
        beds,
        attempts,
        won: res.filter((c) => c === 201).length,
        rejected: res.filter((c) => c === 409).length,
        other: res.filter((c) => c !== 201 && c !== 409).length,
        availableAfter: s.available.men,
        holdsAfter: Object.keys(s.holds).length,
        ms,
      });
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setRunning(false);
    }
  };

  const correct = result && result.other === 0 && result.rejected === result.attempts - result.beds && result.won === result.beds && result.availableAfter === 0 && result.holdsAfter === result.beds;

  return (
    <div className="panel-body">
      <h2>Double-booking check</h2>
      <p>
        On a cold-wave night several teams phone in at once. This sends many “hold a bed” requests at the same moment to a test shelter
        with only a few beds. Every bed should go to exactly one team.
      </p>
      <div className="row wrap">
        <label className="field inline">
          <span>Beds</span>
          <input type="number" min={1} max={20} value={beds} onChange={(e) => setBeds(Math.max(1, Math.min(20, Number(e.target.value))))} />
        </label>
        <label className="field inline">
          <span>Simultaneous requests</span>
          <input type="number" min={2} max={100} value={attempts} onChange={(e) => setAttempts(Math.max(2, Math.min(100, Number(e.target.value))))} />
        </label>
      </div>
      <button className="btn primary" onClick={() => void run()} disabled={running}>
        {running ? 'Sending requests…' : `Send ${attempts} requests at once`}
      </button>
      {result && (
        <div className={`race-result ${correct ? 'ok' : 'bad'}`} role="status">
          <div className="race-grid" aria-hidden="true">
            {Array.from({ length: result.attempts }, (_, i) => (
              <span key={i} className={i < result.won ? 'won' : 'lost'} />
            ))}
          </div>
          <p>
            <strong>{result.won}</strong> got a bed, <strong>{result.rejected}</strong> were told the shelter is full
            {result.other ? `, ${result.other} failed in transit` : ''}. Afterwards the shelter shows {result.availableAfter} free and{' '}
            {result.holdsAfter} held, out of {result.beds}. All {result.attempts} answered in {result.ms} ms.
          </p>
          <p className="fine">
            {correct
              ? 'No bed was given twice. One conditional write on the shelter’s DynamoDB item decides each bed.'
              : 'Unexpected result. Check the API logs in CloudWatch.'}
          </p>
        </div>
      )}
    </div>
  );
}
