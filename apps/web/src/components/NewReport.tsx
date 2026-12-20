import { useState } from 'react';
import type { BedCategory, VulnerabilityFlags } from '@alaav/core';
import { EMPTY_FLAGS } from '@alaav/core';
import { api, newKey, type ParsedIntake } from '../api';
import { BAND_COLOR, BAND_LABEL, CATEGORY_LABEL, FLAG_LABEL } from '../format';
import { VoiceNote } from './VoiceNote';

interface Props {
  voiceEnabled: boolean;
  pin: { lat: number; lng: number } | null;
  onCreated: (id: string) => void;
  onError: (msg: string) => void;
  onCancel: () => void;
}

const EXAMPLES = [
  'Buzurg aadmi ~70 saal, Kashmere Gate ISBT flyover ke neeche, bheeg gaya hai, kambal nahi',
  'Woman with 2 kids near Nizamuddin dargah, baby has fever, no blanket',
];

export function NewReport({ voiceEnabled, pin, onCreated, onError, onCancel }: Props) {
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<ParsedIntake | null>(null);
  const [category, setCategory] = useState<BedCategory>('men');
  const [groupSize, setGroupSize] = useState(1);
  const [flags, setFlags] = useState<VulnerabilityFlags>({ ...EMPTY_FLAGS });
  const [landmark, setLandmark] = useState('');
  const [reader, setReader] = useState(false);
  const [saving, setSaving] = useState(false);
  const [voiceNote, setVoiceNote] = useState<string | null>(null);
  // One key per form instance: a double-click or retry after a timeout can never create two reports.
  const [idemKey] = useState(newKey);

  const apply = (p: ParsedIntake) => {
    setParsed(p);
    setCategory(p.category);
    setGroupSize(p.category === 'family' ? p.groupSize : 1);
    setFlags(p.flags);
    setLandmark(p.landmark);
  };

  const read = async () => {
    setReader(true);
    try {
      apply(await api.parse(text));
      setVoiceNote(null);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setReader(false);
    }
  };

  const save = async () => {
    if (!pin) return;
    setSaving(true);
    try {
      const r = await api.create(
        { category, groupSize, approxAge: parsed?.approxAge, location: pin, landmark, notes: text, flags, reportedBy: 'Console' },
        idemKey,
      );
      onCreated(r.requestId);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="panel-body">
      <h2>New field report</h2>
      <label className="field">
        <span>What did the team see?</span>
        <textarea
          rows={4}
          value={text}
          maxLength={1000}
          placeholder="Paste or type the message from the field team, or record a voice note. English, Hindi or Hinglish."
          onChange={(e) => { setText(e.target.value); setParsed(null); }}
        />
      </label>
      <VoiceNote
        enabled={voiceEnabled}
        onResult={(transcript, intake, note) => {
          setText(transcript);
          apply(intake);
          setVoiceNote(note);
        }}
      />
      <div className="row wrap">
        <button className="btn" onClick={() => void read()} disabled={text.trim().length < 3 || reader}>
          {reader ? 'Reading…' : 'Read report'}
        </button>
        {!text &&
          EXAMPLES.map((ex) => (
            <button key={ex} className="btn ghost small" onClick={() => setText(ex)}>
              Try: {ex.slice(0, 28)}…
            </button>
          ))}
      </div>

      {parsed && (
        <>
          {voiceNote && <p className="fine">{voiceNote}</p>}
          {parsed.disagreements && parsed.disagreements.length > 0 && (
            <div className="callout" role="note">
              Bedrock and the keyword rules read this differently:{' '}
              {parsed.disagreements
                .map((d) => `${FLAG_LABEL[d.field] ?? d.field} (rules: ${d.rules}, Bedrock: ${d.bedrock})`)
                .join('; ')}
              . Bedrock’s reading is used below; check it before adding.
            </div>
          )}
          <p className="fine">
            {parsed.parser === 'bedrock'
              ? `Read by Amazon Bedrock (${parsed.modelId ?? 'Nova Lite'}), cross-checked with the keyword rules.`
              : parsed.fallbackReason === 'HourlyQuotaReached'
                ? 'This demo’s hourly Amazon Bedrock budget is used up, so the built-in rules parser read it.'
                : parsed.fallbackReason
                  ? `Amazon Bedrock didn’t answer (${parsed.fallbackReason}), so the built-in rules parser read it.`
                : 'Read by the built-in rules parser.'}{' '}
            Check and correct anything below.
          </p>
          <div className="preview" style={{ borderColor: BAND_COLOR[parsed.risk.band] }}>
            {Object.keys(flags).some(k => flags[k as keyof VulnerabilityFlags] !== parsed.flags[k as keyof VulnerabilityFlags])
              ? 'Flags changed. Risk will be recalculated when added.'
              : <>Risk preview <strong style={{ color: BAND_COLOR[parsed.risk.band] }}>{parsed.risk.score}, {BAND_LABEL[parsed.risk.band].toLowerCase()}</strong></>}
          </div>
        </>
      )}

      <fieldset className="field">
        <legend>Bed type</legend>
        <div className="seg">
          {(['men', 'women', 'family'] as BedCategory[]).map((c) => (
            <button key={c} className={category === c ? 'on' : ''} aria-pressed={category === c} onClick={() => { setCategory(c); setGroupSize(c === 'family' ? groupSize : 1); }}>
              {CATEGORY_LABEL[c]}
            </button>
          ))}
        </div>
      </fieldset>
      {category === 'family' && (
        <label className="field inline">
          <span>People in group</span>
          <input type="number" min={2} max={12} value={groupSize} onChange={(e) => setGroupSize(Math.max(1, Math.min(12, Number(e.target.value))))} />
        </label>
      )}
      <fieldset className="field">
        <legend>What applies</legend>
        <div className="toggles">
          {(Object.keys(EMPTY_FLAGS) as (keyof VulnerabilityFlags)[]).map((k) => (
            <label key={k} className={flags[k] ? 'on' : ''}>
              <input type="checkbox" checked={flags[k]} onChange={(e) => setFlags({ ...flags, [k]: e.target.checked })} />
              {FLAG_LABEL[k]}
            </label>
          ))}
        </div>
      </fieldset>
      <label className="field">
        <span>Landmark</span>
        <input value={landmark} maxLength={120} onChange={(e) => setLandmark(e.target.value)} placeholder="e.g. Kashmere Gate ISBT flyover" />
      </label>
      <p className={pin ? 'fine' : 'callout'}>
        {pin ? `Location pinned at ${pin.lat.toFixed(4)}, ${pin.lng.toFixed(4)}. Click the map to move it.` : 'Click the map where the person is.'}
      </p>
      <div className="row">
        <button className="btn primary" disabled={!pin || saving || reader || (category === 'family' && groupSize < 2)} onClick={() => void save()}>
          {saving ? 'Adding…' : 'Add to queue'}
        </button>
        <button className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
