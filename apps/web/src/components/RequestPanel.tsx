import { useMemo, useState } from 'react';
import { isCompatible, travelMinutes, type RescueRequest, type Shelter } from '@alaav/core';
import { api, ApiFailure, newKey } from '../api';
import { BAND_COLOR, BAND_LABEL, CATEGORY_LABEL, bedsFree, vanMinutes, FLAG_LABEL, STATUS_LABEL, clockIST, countdown, personSummary } from '../format';

interface Props {
  request: RescueRequest;
  shelters: Shelter[];
  now: number;
  onChanged: (msg: string) => void;
  onError: (msg: string) => void;
}

export function RequestPanel({ request: r, shelters, now, onChanged, onError }: Props) {
  const [busy, setBusy] = useState<string | null>(null);
  const options = useMemo(
    () =>
      shelters
        .filter((s) => s.capacity[r.category] > 0)
        .map((s) => ({
          s,
          minutes: travelMinutes(r.location, s.location),
          free: s.available[r.category],
          blocked: !isCompatible(r, s),
        }))
        .sort((a, b) => a.minutes - b.minutes)
        .slice(0, 8),
    [shelters, r],
  );

  const run = async (label: string, fn: () => Promise<unknown>, success: string) => {
    setBusy(label);
    try {
      await fn();
      onChanged(success);
    } catch (e) {
      const err = e as ApiFailure;
      const msg: Record<string, string> = {
        NO_BEDS: 'That shelter just ran out of beds for this category. Pick another one.',
        REQUEST_NOT_OPEN: 'Another dispatcher already acted on this report. The list has been refreshed.',
        INCOMPATIBLE: 'Check room size and wheelchair access for this shelter.',
        HOLD_LOST: 'The hold expired and the bed was released. The report is waiting again; hold a new bed.',
      };
      onError(msg[err.code] ?? err.message);
    } finally {
      setBusy(null);
    }
  };

  const shelterName = (id?: string) => shelters.find((s) => s.shelterId === id)?.name.replace('Rain Basera – ', '') ?? id;
  const maxPoints = Math.max(...r.risk.factors.map((f) => f.points), 1);

  return (
    <div className="panel-body">
      <header className="detail-head">
        <div className="risk-badge" style={{ borderColor: BAND_COLOR[r.risk.band], color: BAND_COLOR[r.risk.band] }}>
          <span className="risk-num">{r.risk.score}</span>
          <span className="risk-band">{BAND_LABEL[r.risk.band]}</span>
        </div>
        <div>
          <h2>{personSummary(r)}</h2>
          <p className="muted">
            {r.landmark || 'Pinned location'}, reported {clockIST(r.createdAt)} by {r.reportedBy}
          </p>
          <p className="status-line">
            {CATEGORY_LABEL[r.category]} bed needed. Status: <strong>{STATUS_LABEL[r.status]}</strong>
            {r.status === 'held' && r.shelterId ? ` at ${shelterName(r.shelterId)}` : ''}
          </p>
        </div>
      </header>

      {r.notes && <blockquote className="note">{r.notes}</blockquote>}

      {Object.entries(r.flags).some(([, v]) => v) && (
        <ul className="chips" aria-label="Vulnerabilities">
          {Object.entries(r.flags)
            .filter(([, v]) => v)
            .map(([k]) => (
              <li key={k}>{FLAG_LABEL[k]}</li>
            ))}
        </ul>
      )}

      <h3>Why this score</h3>
      <ul className="factors">
        {r.risk.factors.map((f) => (
          <li key={f.label}>
            <span className="f-label">{f.label}</span>
            <span className="f-bar">
              <span style={{ width: `${(f.points / maxPoints) * 100}%`, background: BAND_COLOR[r.risk.band] }} />
            </span>
            <span className="f-pts">+{f.points}</span>
          </li>
        ))}
      </ul>
      <p className="fine">
        Recalculated with tonight’s weather: {r.risk.weather.temperatureC}°C, wind {r.risk.weather.windKmh} km/h, feels like{' '}
        {r.risk.effectiveTempC}°C ({r.risk.weather.source}). Triage aid, not a medical assessment.
      </p>

      {r.status === 'held' && r.holdExpiresAt && (
        <div className="held-box">
          <p>
            Bed held at <strong>{shelterName(r.shelterId)}</strong>. The hold ends in{' '}
            <strong className="tabular">{countdown(r.holdExpiresAt, now)}</strong>, then the bed returns to the pool.
          </p>
          <div className="row">
            <button className="btn primary" disabled={!!busy} onClick={() => run('arrive', () => api.arrive(r.requestId), 'Checked in at the shelter')}>
              {busy === 'arrive' ? 'Checking in…' : 'Mark arrived'}
            </button>
            <button className="btn" disabled={!!busy} onClick={() => run('release', () => api.release(r.requestId), 'Hold released; bed returned')}>
              Release bed
            </button>
          </div>
        </div>
      )}

      {r.status === 'open' && (
        <>
          <h3>Hold a bed</h3>
          <ul className="shelter-options">
            {options.map(({ s, minutes, free, blocked }) => (
              <li key={s.shelterId}>
                <div>
                  <span className="o-name">{s.name.replace('Rain Basera – ', '')}</span>
                  <span className="o-sub">
                    {vanMinutes(minutes)} by van (est.), {bedsFree(free, r.category)}
                    {s.medicalDesk ? ', medical desk' : ''}
                    {blocked ? ', incompatible room size or access' : ''}
                  </span>
                </div>
                <button
                  className="btn small"
                  disabled={!!busy || free === 0 || blocked}
                  onClick={() => run(s.shelterId, () => api.hold(r.requestId, s.shelterId, newKey()), `Bed held at ${s.name.replace('Rain Basera – ', '')}`)}
                >
                  {busy === s.shelterId ? 'Holding…' : free === 0 ? 'Full' : 'Hold bed'}
                </button>
              </li>
            ))}
          </ul>
          {options.length === 0 && <p className="empty">No shelter takes {CATEGORY_LABEL[r.category].toLowerCase()} guests. Call the zonal control room.</p>}
        </>
      )}

      {(r.status === 'open' || r.status === 'held') && (
        <button className="btn ghost danger" disabled={!!busy} onClick={() => run('decline', () => api.decline(r.requestId), 'Marked as declined. Send a blanket and follow up.')}>
          Person declined shelter
        </button>
      )}
    </div>
  );
}
