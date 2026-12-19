import React, { useEffect, useRef, useState } from 'react';
import { RADAR_PARAM_SPECS as MODEL_SPECS, validateRadarParamDraft } from './live-metrics.js';

const SCALAR_KEYS = ['min_gate', 'max_gate', 'max_moving_gate', 'max_still_gate', 'unmanned_duration_s', 'out_polarity'];

function cloneValues(values) {
  if (!values) return null;
  return {
    ...values,
    move_threshold: Array.isArray(values.move_threshold) ? [...values.move_threshold] : [],
    still_threshold: Array.isArray(values.still_threshold) ? [...values.still_threshold] : [],
  };
}

export function buildRadarParamsDiff(initial, draft) {
  if (!initial || !draft) return {};
  const payload = {};
  for (const key of SCALAR_KEYS) {
    if (draft[key] != null && draft[key] !== initial[key]) payload[key] = draft[key];
  }
  for (const arrKey of ['move_threshold', 'still_threshold']) {
    if (!Array.isArray(draft[arrKey])) continue;
    const initArr = Array.isArray(initial[arrKey]) ? initial[arrKey] : [];
    const sparse = Array.from({ length: draft[arrKey].length }, (_, i) => (
      draft[arrKey][i] != null && draft[arrKey][i] !== initArr[i] ? draft[arrKey][i] : null
    ));
    if (sparse.some(v => v != null)) payload[arrKey] = sparse;
  }
  return payload;
}

export function buildRadarParamsBase(initial, diff) {
  if (!initial || !diff) return null;
  const base = {};
  for (const key of SCALAR_KEYS) {
    if (diff[key] != null && initial[key] != null) base[key] = initial[key];
  }
  for (const arrKey of ['move_threshold', 'still_threshold']) {
    if (!Array.isArray(diff[arrKey])) continue;
    const initArr = Array.isArray(initial[arrKey]) ? initial[arrKey] : [];
    const sparse = diff[arrKey].map((v, i) => (v != null && initArr[i] != null ? initArr[i] : null));
    if (sparse.some(v => v != null)) base[arrKey] = sparse;
  }
  return Object.keys(base).length ? base : null;
}

export function findRadarParamsConflict(editedBase, latestLoaded, diff) {
  if (!editedBase || !latestLoaded || !diff) return [];
  const conflicts = [];
  for (const key of SCALAR_KEYS) {
    if (diff[key] != null && latestLoaded[key] !== editedBase[key]) conflicts.push(key);
  }
  for (const arrKey of ['move_threshold', 'still_threshold']) {
    if (!Array.isArray(diff[arrKey])) continue;
    for (let i = 0; i < diff[arrKey].length; i++) {
      if (diff[arrKey][i] != null && latestLoaded[arrKey]?.[i] !== editedBase[arrKey]?.[i]) {
        conflicts.push(`${arrKey}[${i}]`);
      }
    }
  }
  return conflicts;
}

export function rebaseRadarDraft(editedBase, latestLoaded, draft) {
  if (!editedBase || !latestLoaded || !draft) return cloneValues(latestLoaded);
  const diff = buildRadarParamsDiff(editedBase, draft);
  const next = cloneValues(latestLoaded);
  for (const key of SCALAR_KEYS) {
    if (diff[key] != null) next[key] = diff[key];
  }
  for (const arrKey of ['move_threshold', 'still_threshold']) {
    if (!Array.isArray(diff[arrKey]) || !Array.isArray(next[arrKey])) continue;
    for (let i = 0; i < diff[arrKey].length; i++) {
      if (diff[arrKey][i] != null) next[arrKey][i] = diff[arrKey][i];
    }
  }
  return next;
}

export default function RadarParamsPanel({ u, session, snap, locked }) {
  const model = String(snap.radarParams?.model || snap.identity?.configured_model || '').toLowerCase();
  const spec = MODEL_SPECS[model] || null;
  const eng = snap.radarEngineering;
  const rp = snap.radarParams;
  const loaded = rp?.values || null;
  const op = snap.radarOp;
  const commit = snap.lastCommittedRadarWrite || null;
  const pendingWrite = snap.pendingRadarWrite || (op?.state === 'unknown' && op?.actionId === 'radar.params_set' ? op : null);
  const writeUnknown = Boolean(pendingWrite && pendingWrite.state === 'unknown');
  const busy = op?.state === 'running' || pendingWrite?.state === 'running';
  const [baseState, setBaseState] = useState(null);
  const [draft, setDraft] = useState(null);
  const [conflict, setConflict] = useState(null);
  const [abandonWarn, setAbandonWarn] = useState(false);
  const writeAbandoned = Boolean(!writeUnknown && (abandonWarn || snap.radarAbandoned));
  const appliedCommitSeqRef = useRef(commit?.seq ?? 0);
  const inflightSaveRef = useRef(null);
  const loadedStamp = `${snap.generation}:${model}:${rp?.state ?? 'none'}:${rp?.read_ms ?? 'none'}:${JSON.stringify(loaded)}`;
  const lastLoadedStampRef = useRef(null);

  useEffect(() => {
    if (!loaded) {
      lastLoadedStampRef.current = loadedStamp;
      appliedCommitSeqRef.current = commit?.seq ?? 0;
      inflightSaveRef.current = null;
      setBaseState(null);
      setDraft(null);
      setConflict(null);
      return;
    }
    const stampChanged = lastLoadedStampRef.current !== loadedStamp;
    lastLoadedStampRef.current = loadedStamp;
    if (!baseState || baseState.gen !== snap.generation || baseState.model !== model || !draft) {
      appliedCommitSeqRef.current = commit?.seq ?? 0;
      inflightSaveRef.current = null;
      setBaseState({ gen: snap.generation, model, values: cloneValues(loaded) });
      setDraft(cloneValues(loaded));
      setConflict(null);
      if (baseState?.gen !== snap.generation) setAbandonWarn(false);
      return;
    }
    const isOwnCommit = Boolean(
      commit
      && commit.seq > appliedCommitSeqRef.current
      && (!commit.model || commit.model === model)
    );
    if (isOwnCommit) {
      appliedCommitSeqRef.current = commit.seq;
      const postEditBase = inflightSaveRef.current
        && inflightSaveRef.current.gen === snap.generation
        && inflightSaveRef.current.model === model
        ? inflightSaveRef.current.submittedDraft
        : draft;
      const mergedDraft = postEditBase ? rebaseRadarDraft(postEditBase, loaded, draft) : cloneValues(loaded);
      inflightSaveRef.current = null;
      setConflict(null);
      setDraft(mergedDraft);
      setBaseState({ gen: snap.generation, model, values: cloneValues(loaded) });
      return;
    }
    if (op?.actionId === 'radar.params_set' && op?.state === 'running') {
      return;
    }
    if (!stampChanged && op?.actionId === 'radar.params_read' && (op?.state === 'running' || op?.state === 'failed')) {
      return;
    }
    if (op?.actionId === 'radar.params_set' && (op?.state === 'failed' || op?.state === 'unknown')) {
      inflightSaveRef.current = null;
    }
    const currentDiff = buildRadarParamsDiff(baseState.values, draft);
    if (!Object.keys(currentDiff).length) {
      setBaseState({ gen: snap.generation, model, values: cloneValues(loaded) });
      setDraft(cloneValues(loaded));
      setConflict(null);
      return;
    }
    const found = findRadarParamsConflict(baseState.values, loaded, currentDiff);
    if (found.length > 0) {
      setConflict(found);
      return;
    }
    setConflict(null);
    setDraft(rebaseRadarDraft(baseState.values, loaded, draft));
    setBaseState({ gen: snap.generation, model, values: cloneValues(loaded) });
  }, [loadedStamp, commit?.seq ?? 0, op?.state ?? '', op?.opId ?? '']);

  const supportsEng = Boolean(eng?.supported || snap.actions?.some(a => a.action_id === 'radar.eng_mode'));
  const supportsRead = Boolean(rp?.supported || snap.actions?.some(a => a.action_id === 'radar.params_read'));
  const supportsWrite = Boolean(spec && snap.actions?.some(a => a.action_id === 'radar.params_set'));
  const validation = draft && spec ? validateRadarParamDraft(model, draft) : { ok: false };
  const diff = buildRadarParamsDiff(baseState?.values || loaded, draft);
  const hasChanges = Object.keys(diff).length > 0;
  const statusText = writeUnknown ? u.radarParamStates.unknown
    : op?.state === 'succeeded' && op?.actionId === 'radar.params_set'
      ? (op.reconciled ? u.radarParamStates.reconciled : u.radarParamStates.verified)
      : op?.state === 'failed' ? `${u.radarParamStates.failed}${op.reason ? ` (${op.reason})` : ''}`
        : u.radarParamStates[rp?.state] || rp?.state || u.radarParamStates.unloaded;

  const unknownReasonText = writeUnknown && pendingWrite?.reason
    ? (u.radarUnknownReasons?.[pendingWrite.reason] || null)
    : null;
  const readFailed = Boolean(op?.actionId === 'radar.params_read' && op?.state === 'failed');
  const readReasonText = readFailed && op?.reason
    ? (u.radarReadReasons?.[op.reason] || op.reason)
    : null;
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
          onClick={async () => {
            const reqGen = snap.generation;
            const reqModel = model;
            const res = await session.readRadarParams();
            const latestSnap = session.snapshot();
            const liveModel = String(res?.radarParams?.model || latestSnap.identity?.configured_model || '').toLowerCase();
            if (
              res?.ok === true
              && res.generation === reqGen
              && latestSnap.generation === reqGen
              && liveModel === reqModel
              && res.radarParams?.state === 'ready'
              && res.radarParams?.values
            ) {
              const latest = cloneValues(res.radarParams.values);
              inflightSaveRef.current = null;
              setConflict(null);
              setAbandonWarn(false);
              setBaseState({ gen: reqGen, model: reqModel, values: latest });
              setDraft(cloneValues(latest));
            }
          }}>{u.radarRead}</button>
        {writeUnknown && <>
          <button type="button" className="primary-button" disabled={locked || busy}
            onClick={() => session.recoverRadarOp()}>{u.radarCheckResult}</button>
          <button type="button" className="secondary-button" disabled={busy}
            onClick={() => { setAbandonWarn(true); session.abandonRadarOp(); }}>{u.radarAbandon}</button>
        </>}
      </div>
      {readFailed && <p role="alert" data-testid="radar-read-error" data-radar-read-reason={op?.reason || ''} className="text-sm text-red-600">{u.radarReadFailed}{readReasonText ? `（${readReasonText}）` : ''}</p>}
      {writeUnknown && <p role="alert" data-testid="radar-unknown-banner" data-radar-unknown-reason={pendingWrite?.reason || ''} className="text-sm text-amber-700 dark:text-amber-300">{u.radarUnknownBanner}{unknownReasonText ? `（${unknownReasonText}）` : ''}</p>}
      {writeAbandoned && <p role="status" data-testid="radar-abandoned-banner" className="text-sm text-amber-700 dark:text-amber-300">{u.radarAbandoned}</p>}
      {conflict && conflict.length > 0 && <p role="alert" data-testid="radar-conflict-banner" className="text-sm text-red-600">{u.radarConflict} ({conflict.join(', ')})</p>}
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
            disabled={locked || busy || !supportsWrite || !hasChanges || !validation.ok || Boolean(conflict) || writeUnknown}
            onClick={() => {
              inflightSaveRef.current = {
                gen: snap.generation,
                model,
                submittedDraft: cloneValues(draft),
              };
              session.setRadarParams(diff, baseState?.values || loaded);
            }}>{u.radarSave}</button>
          <button type="button" className="secondary-button" disabled={locked || busy || (!hasChanges && !conflict)}
            onClick={() => {
              setConflict(null);
              if (loaded) {
                setBaseState({ gen: snap.generation, model, values: cloneValues(loaded) });
                setDraft(cloneValues(loaded));
              }
            }}>{u.radarDiscard}</button>
        </div>
      </>}
    </section>}
  </div>;
}
