import React, { useEffect, useState } from 'react';
import { RADAR_PARAM_SPECS as MODEL_SPECS, validateRadarParamDraft } from './live-metrics.js';

function buildRadarParamsDiff(initial, draft) {
  if (!initial || !draft) return {};
  const payload = {};
  for (const key of ['min_gate', 'max_gate', 'max_moving_gate', 'max_still_gate', 'unmanned_duration_s', 'out_polarity']) {
    if (draft[key] != null && draft[key] !== initial[key]) payload[key] = draft[key];
  }
  if (Array.isArray(draft.move_threshold) && JSON.stringify(draft.move_threshold) !== JSON.stringify(initial.move_threshold)) {
    payload.move_threshold = [...draft.move_threshold];
  }
  if (Array.isArray(draft.still_threshold) && JSON.stringify(draft.still_threshold) !== JSON.stringify(initial.still_threshold)) {
    payload.still_threshold = [...draft.still_threshold];
  }
  return payload;
}

export default function RadarParamsPanel({ u, session, snap, locked }) {
  const model = String(snap.radarParams?.model || snap.identity?.configured_model || '').toLowerCase();
  const spec = MODEL_SPECS[model] || null;
  const eng = snap.radarEngineering;
  const rp = snap.radarParams;
  const loaded = rp?.values || null;
  const op = snap.radarOp;
  const busy = op?.state === 'running';
  const [draft, setDraft] = useState(null);
  const stamp = `${snap.generation}:${rp?.read_ms ?? 'none'}:${JSON.stringify(loaded)}`;

  useEffect(() => {
    setDraft(loaded ? {
      ...loaded,
      move_threshold: Array.isArray(loaded.move_threshold) ? [...loaded.move_threshold] : [],
      still_threshold: Array.isArray(loaded.still_threshold) ? [...loaded.still_threshold] : [],
    } : null);
  }, [stamp]);

  const supportsEng = Boolean(eng?.supported || snap.actions?.some(a => a.action_id === 'radar.eng_mode'));
  const supportsRead = Boolean(rp?.supported || snap.actions?.some(a => a.action_id === 'radar.params_read'));
  const supportsWrite = Boolean(spec && snap.actions?.some(a => a.action_id === 'radar.params_set'));
  const validation = draft && spec ? validateRadarParamDraft(model, draft) : { ok: false };
  const diff = buildRadarParamsDiff(loaded, draft);
  const hasChanges = Object.keys(diff).length > 0;
  const statusText = op?.state === 'unknown' ? u.radarParamStates.unknown
    : op?.state === 'succeeded' && op?.actionId === 'radar.params_set' ? u.radarParamStates.verified
      : op?.state === 'failed' ? `${u.radarParamStates.failed}${op.reason ? ` (${op.reason})` : ''}`
        : u.radarParamStates[rp?.state] || rp?.state || u.radarParamStates.unloaded;

  const parseIntOrNull = (raw) => (raw === '' ? null : Number(raw));
  const setBasic = (key, raw) => setDraft(prev => prev ? { ...prev, [key]: parseIntOrNull(raw) } : prev);
  const setGate = (arrKey, idx, raw) => setDraft(prev => {
    if (!prev || !Array.isArray(prev[arrKey])) return prev;
    const next = [...prev[arrKey]];
    next[idx] = parseIntOrNull(raw);
    return { ...prev, [arrKey]: next };
  });

  return <div className="space-y-5" data-testid="radar-params-panel">
    {supportsEng && <section className="soft-surface space-y-3 p-4" data-testid="radar-eng-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-semibold">{u.engTitle}</h4>
        <span className="muted text-xs" role="status" data-eng-state={eng?.state || 'off'}>
          {u.engStates[eng?.state] || eng?.state || u.engStates.off}{eng?.last_error ? ` · ${eng.last_error}` : ''}
        </span>
      </div>
      <p className="muted text-sm">{u.engHint}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="primary-button" disabled={locked || busy || eng?.state === 'on'}
          onClick={() => session.setRadarEngineering(true)}>{u.engEnable}</button>
        <button type="button" className="secondary-button" disabled={locked || busy || !eng?.active}
          onClick={() => session.setRadarEngineering(false)}>{u.engStop}</button>
      </div>
    </section>}

    {(supportsRead || supportsWrite) && spec && <section className="soft-surface space-y-4 p-4" data-testid="radar-write-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-semibold">{u.radarParams} · {model.toUpperCase()}</h4>
        <span className="muted text-xs" role="status" data-radar-params-state={op?.state || rp?.state || 'unloaded'}>
          {statusText}{rp?.last_error ? ` · ${rp.last_error}` : ''}
        </span>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="secondary-button" disabled={locked || busy}
          onClick={() => session.readRadarParams()}>{u.radarRead}</button>
      </div>
      {draft && <>
        <div className="grid gap-3 sm:grid-cols-2">
          {spec.basic.map(([key, min, max]) => (
            <label key={key} className="text-sm font-semibold">{u.radarFields[key] || key} ({min}..{max})
              <input className="field mt-1" type="number" min={min} max={max} step="1"
                data-radar-field={key} disabled={locked || busy || !supportsWrite}
                value={draft[key] ?? ''} onChange={e => setBasic(key, e.target.value)} />
            </label>
          ))}
        </div>
        <div className="grid max-h-72 gap-2 overflow-y-auto">
          {Array.from({ length: spec.gates }, (_, i) => (
            <div key={i} className="grid grid-cols-[4rem_1fr_1fr] items-center gap-2 text-xs">
              <span className="muted">{u.radarFields.gate} {i}</span>
              <label>{u.radarFields.move_threshold}
                <input className="field mt-1" type="number" min={0} max={spec.thMax} step="1"
                  data-radar-gate={`move.${i}`} disabled={locked || busy || !supportsWrite}
                  value={draft.move_threshold?.[i] ?? ''} onChange={e => setGate('move_threshold', i, e.target.value)} />
              </label>
              <label>{u.radarFields.still_threshold}
                <input className="field mt-1" type="number" min={0} max={spec.thMax} step="1"
                  data-radar-gate={`still.${i}`} disabled={locked || busy || !supportsWrite}
                  value={draft.still_threshold?.[i] ?? ''} onChange={e => setGate('still_threshold', i, e.target.value)} />
              </label>
            </div>
          ))}
        </div>
        {!validation.ok && <p role="alert" className="text-sm text-red-600">{validation.error}</p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" className="primary-button"
            disabled={locked || busy || !supportsWrite || !hasChanges || !validation.ok}
            onClick={() => session.setRadarParams(diff)}>{u.radarSave}</button>
          <button type="button" className="secondary-button" disabled={locked || busy || !hasChanges}
            onClick={() => setDraft({
              ...loaded,
              move_threshold: [...(loaded.move_threshold || [])],
              still_threshold: [...(loaded.still_threshold || [])],
            })}>{u.radarDiscard}</button>
        </div>
      </>}
    </section>}
  </div>;
}
