import React from 'react';

// Radial bands, not XY positions. Infinity is a disabled upper filter,
// never a claim about the module's physical detection distance.
export default function RangeConfig({ u, draft, panel, edit, feature, writable, errors }) {
  const min = draft['range.min_cm'];
  const max = draft['range.max_cm'];
  const split = draft['areas.split_cm'];
  const scale = Math.max(100, Number(min) || 0, Number(max) || 0, Number(split) || 0);
  const x = value => 20 + 320 * Math.max(0, Math.min(scale, Number(value) || 0)) / scale;
  const keys = panel === 'boundary'
    ? ['range.min_cm', 'range.max_cm']
    : ['areas.split_cm', 'areas.confirm_s', 'areas.clear_s', 'areas.pass_speed_cm_s'];
  return <div className="space-y-4" data-testid="range-config">
    <p className="muted text-sm">{panel === 'boundary' ? u.rangeFilterHint : u.rangeBandsHint}</p>
    <svg viewBox="0 0 360 90" className="w-full max-w-xl" role="img" aria-label={u.distanceBands}>
      <rect x="20" y="24" width="320" height="20" rx="6" fill="#e2e8f0"/>
      <rect x={x(min)} y="24" width={Math.max(0, x(max === 0 ? scale : max) - x(min))} height="20" rx="4" fill="#10b981" opacity=".4"/>
      {panel === 'areas' && Number.isFinite(split) && <line x1={x(split)} x2={x(split)} y1="12" y2="55" stroke="#047857" strokeWidth="3"/>}
      <text x="20" y="75" fontSize="12" fill="currentColor">0 cm</text>
      <text x="340" y="75" textAnchor="end" fontSize="12" fill="currentColor">{max === 0 ? u.noUpperLimit : `${scale} cm`}</text>
    </svg>
    <div className="grid gap-3 sm:grid-cols-2">{keys.filter(writable).map(key => {
      const cap = feature(key);
      return <label key={key} className="text-sm font-semibold">{u.rangeFields[key]} ({cap.unit})
        <input className="field mt-2" type="number" data-config-key={key}
          min={cap.minimum} max={cap.maximum} step={cap.step} value={draft[key] ?? ''}
          aria-invalid={!!errors[key]}
          onChange={event => edit(key, event.target.value === '' ? null : Number(event.target.value))}/>
        {errors[key] && <span role="alert" className="text-xs text-red-600">{errors[key]}</span>}
      </label>;
    })}</div>
    {panel === 'areas' && <p className="muted text-xs">{u.rangeBandStatus}</p>}
  </div>;
}
