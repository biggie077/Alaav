import { CircleMarker, MapContainer, Polyline, TileLayer, Tooltip, useMap, useMapEvents } from 'react-leaflet';
import { useEffect } from 'react';
import type { Assignment, RescueRequest, Shelter } from '@alaav/core';
import { BAND_COLOR, personSummary } from '../format';

interface Props {
  shelters: Shelter[];
  requests: RescueRequest[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  lines: Assignment[];
  pin: { lat: number; lng: number } | null;
  pinMode: boolean;
  onPin: (p: { lat: number; lng: number }) => void;
  focus: { lat: number; lng: number } | null;
}

function ClickToPin({ active, onPin }: { active: boolean; onPin: Props['onPin'] }) {
  useMapEvents({
    click(e) {
      if (active) onPin({ lat: +e.latlng.lat.toFixed(5), lng: +e.latlng.lng.toFixed(5) });
    },
  });
  return null;
}

function FlyTo({ focus }: { focus: Props['focus'] }) {
  const map = useMap();
  useEffect(() => {
    if (focus) map.flyTo([focus.lat, focus.lng], Math.max(map.getZoom(), 13), { duration: 0.6 });
  }, [focus, map]);
  return null;
}

/**
 * Keeps everything that matters on screen: on first load every waiting person and shelter, and whenever
 * the plan view changes every dispatch line end. It refits only when that set changes, not on each 5 s poll,
 * so it never fights a dispatcher who is panning. Extra bottom padding clears the legend.
 */
function FitBounds({ points, fitKey }: { points: [number, number][]; fitKey: string }) {
  const map = useMap();
  useEffect(() => {
    if (points.length === 0) return;
    map.fitBounds(points, { paddingTopLeft: [32, 32], paddingBottomRight: [32, 72], maxZoom: 14, animate: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitKey, map]);
  return null;
}

const totalFree = (s: Shelter) => s.available.men + s.available.women + s.available.family;
const totalCap = (s: Shelter) => s.capacity.men + s.capacity.women + s.capacity.family;

export function MapView({ shelters, requests, selectedId, onSelect, lines, pin, pinMode, onPin, focus }: Props) {
  const byShelter = new Map(shelters.map((s) => [s.shelterId, s]));
  const byReq = new Map(requests.map((r) => [r.requestId, r]));
  const active = requests.filter((r) => r.status === 'open' || r.status === 'held');
  const linePoints: [number, number][] = lines.flatMap((a) => {
    const r = byReq.get(a.requestId);
    const s = byShelter.get(a.shelterId);
    return r && s ? ([[r.location.lat, r.location.lng], [s.location.lat, s.location.lng]] as [number, number][]) : [];
  });
  const fitPoints: [number, number][] = lines.length
    ? [...linePoints, ...active.map((r) => [r.location.lat, r.location.lng] as [number, number])]
    : [...active, ...shelters.filter((s) => totalFree(s) > 0)].map((x) => [x.location.lat, x.location.lng] as [number, number]);
  const fitKey = lines.length
    ? 'plan:' + lines.map((a) => a.requestId + a.shelterId).join('|')
    : `load:${shelters.length > 0 && active.length > 0}`;
  return (
    <div className={`map-wrap${pinMode ? ' pinning' : ''}`}>
      <MapContainer center={[28.625, 77.215]} zoom={12} zoomSnap={0.25} zoomDelta={0.5} className="map" zoomControl={false} preferCanvas>
        <TileLayer
          url={tileUrl}
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>'
          subdomains="abcd"
          maxZoom={19}
        />
        <ClickToPin active={pinMode} onPin={onPin} />
        <FlyTo focus={focus} />
        <FitBounds points={fitPoints} fitKey={fitKey} />

        {lines.map((a) => {
          const r = byReq.get(a.requestId);
          const s = byShelter.get(a.shelterId);
          if (!r || !s) return null;
          return (
            <Polyline
              key={`${a.requestId}-${a.shelterId}`}
              positions={[
                [r.location.lat, r.location.lng],
                [s.location.lat, s.location.lng],
              ]}
              pathOptions={{ color: BAND_COLOR[r.risk.band], weight: 2, opacity: 0.75 }}
            />
          );
        })}

        {shelters.map((s) => {
          const free = totalFree(s);
          const ratio = totalCap(s) ? free / totalCap(s) : 0;
          return (
            <CircleMarker
              key={s.shelterId}
              center={[s.location.lat, s.location.lng]}
              radius={7}
              pathOptions={{
                color: free === 0 ? '#5B6886' : '#A9D4F5',
                weight: 2,
                fillColor: '#A9D4F5',
                fillOpacity: free === 0 ? 0.05 : 0.15 + 0.6 * ratio,
              }}
            >
              <Tooltip direction="top" offset={[0, -6]}>
                <strong>{s.name.replace('Rain Basera – ', '')}</strong>
                <br />
                {free} free: men {s.available.men}, women {s.available.women}, family {s.available.family}
              </Tooltip>
            </CircleMarker>
          );
        })}

        {requests
          .filter((r) => r.status === 'open' || r.status === 'held')
          .map((r) => {
            const selected = r.requestId === selectedId;
            return (
              <CircleMarker
                key={r.requestId}
                center={[r.location.lat, r.location.lng]}
                radius={4 + r.risk.score / 12}
                eventHandlers={{ click: () => onSelect(r.requestId) }}
                pathOptions={{
                  className: `ember band-${r.risk.band.toLowerCase()}${r.status === 'held' ? ' held' : ''}`,
                  color: selected ? '#FFFFFF' : BAND_COLOR[r.risk.band],
                  weight: selected ? 3 : 1,
                  fillColor: BAND_COLOR[r.risk.band],
                  fillOpacity: r.status === 'held' ? 0.35 : 0.85,
                }}
              >
                <Tooltip direction="top" offset={[0, -6]}>
                  {personSummary(r)}, risk {r.risk.score}
                  {r.landmark ? <><br />{r.landmark}</> : null}
                </Tooltip>
              </CircleMarker>
            );
          })}

        {pin && (
          <CircleMarker center={[pin.lat, pin.lng]} radius={9} pathOptions={{ color: '#FFFFFF', weight: 2, dashArray: '3 3', fillOpacity: 0 }} />
        )}
      </MapContainer>
      <div className="map-legend" aria-hidden="true">
        <span><i className="dot" style={{ background: BAND_COLOR.CRITICAL }} />Critical</span>
        <span><i className="dot" style={{ background: BAND_COLOR.HIGH }} />High</span>
        <span><i className="dot" style={{ background: BAND_COLOR.MODERATE }} />Moderate</span>
        <span><i className="dot" style={{ background: BAND_COLOR.LOW }} />Low</span>
        <span><i className="ring" />Shelter (filled = free beds)</span>
      </div>
      {pinMode && <div className="map-hint">Click the map where the person is</div>}
    </div>
  );
}

const cartoKey = import.meta.env.VITE_CARTO_KEY?.trim();
const tileUrl = 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png'
  + (cartoKey ? '?key=' + encodeURIComponent(cartoKey) : '');
