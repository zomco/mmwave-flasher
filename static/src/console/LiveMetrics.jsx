import React from 'react';
import { gateSeriesView, metricPresentation, visibleMetricFields } from './live-metrics.js';

function GateBars({ gates, model, radarLink, reading, zh }) {
  const gateView = gateSeriesView(gates, model, radarLink, reading);
  if (!gateView) return null;
  const pct = (val) => val == null ? 0 : Math.max(0, Math.min(100, (val / gateView.scale) * 100));
  const numText = (val) => (val == null ? '—' : String(val));
  const statusLabel = {
    live: zh ? '实时能量' : 'Live energy',
    disabled: zh ? '工程模式未开启 · 无逐门能量' : 'Engineering mode off · no gate energy',
    stale: zh ? '能量已过期' : 'Energy stale',
    unknown: zh ? '能量状态未知' : 'Energy unknown',
    missing: zh ? '无能量采样' : 'No energy samples',
  }[gateView.energyStatus];
  const thLabel = gateView.thresholdStatus === 'confirmed'
    ? (zh ? '已读回阈值' : 'Confirmed thresholds')
    : (zh ? '阈值未知' : 'Thresholds unknown');
  return <section className="py-4" data-testid="gate-energy" data-energy-state={gateView.energyStatus} data-threshold-state={gateView.thresholdStatus}>
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs">
      <h4 className="font-semibold text-slate-500 dark:text-slate-400">{zh ? '距离门工程数据' : 'Distance-gate data'}</h4>
      <span className="muted">{statusLabel} · {thLabel} · {zh ? `刻度 0–${gateView.scale}` : `Scale 0–${gateView.scale}`}</span>
    </div>
    {gateView.rows.length > 0 && <div className="grid gap-2">
      {gateView.rows.map((row) => <div key={row.gate} className="grid grid-cols-[4rem_1fr_auto] items-center gap-2 text-xs" data-gate={row.gate}>
        <span className="muted">{zh ? `门 ${row.gate}` : `Gate ${row.gate}`}</span>
        <div className="space-y-1">
          <div className="flex h-2.5 overflow-hidden rounded bg-slate-100 dark:bg-white/10">
            {row.move != null && <span className="bg-brand-300" style={{ width: `${pct(row.move)}%` }} title={(gateView.singleEnergy ? (zh ? '能量' : 'Energy') : (zh ? '运动' : 'Moving')) + ` ${row.move}`} />}
          </div>
          {!gateView.singleEnergy && <div className="flex h-2 overflow-hidden rounded bg-slate-100 dark:bg-white/10">
            {row.still != null && <span className="bg-slate-400" style={{ width: `${pct(row.still)}%` }} title={(zh ? '静止' : 'Still') + ` ${row.still}`} />}
          </div>}
        </div>
        <span className="muted whitespace-nowrap tabular-nums">
          {gateView.singleEnergy
            ? `${zh ? '能' : 'E'} ${numText(row.move)} · ${zh ? '动阈' : 'M-Th'} ${numText(row.moveTh)} · ${zh ? '静阈' : 'S-Th'} ${numText(row.stillTh)}`
            : `${zh ? '动' : 'M'} ${numText(row.move)}/${numText(row.moveTh)} · ${zh ? '静' : 'S'} ${numText(row.still)}/${numText(row.stillTh)}`}
        </span>
      </div>)}
    </div>}
  </section>;
}

export default function LiveMetrics({ reading, rows, model, language, t, capabilities = [], rawMetrics = {}, gates = null, radarLink = 'healthy' }) {
  const zh = language === 'zh';
  const fields = visibleMetricFields(reading, capabilities, rawMetrics)
    .map(field => metricPresentation(field, language, t.states, model, Number.isInteger(rawMetrics?.['areas.configured']?.value) ? rawMetrics['areas.configured'].value : null));
  const groups = [
    { id: 'basic', title: zh ? '雷达原生 · 基础数据' : 'Radar · Basic data', items: [] },
    { id: 'advanced', title: zh ? '雷达原生 · 高级数据' : 'Radar · Advanced data', items: [] },
    { id: 'enhanced', title: zh ? '固件增强' : 'Firmware enhancements', items: [] },
  ];
  const [basic, advanced, enhanced] = groups;
  const allowed = id => !capabilities.some(cap => cap.id === id && cap.supported === false);
  if (allowed('presence') && reading.presence !== 'unsupported') basic.items.push({
    key: 'presence', label: zh ? '存在状态' : 'Presence',
    value: t.states[reading.presence] || reading.presence,
    help: zh ? '设备报告的存在状态；未知不等于无人' : 'Device-reported presence; unknown does not mean absent',
  });
  for (const field of fields) {
    (field.group === 'enhanced' ? enhanced : field.category === 'basic' ? basic : advanced).items.push(field);
  }
  const coordinate = (values, quality) => quality !== 'valid'
    ? (t.states[quality] || quality || t.states.unknown)
    : Array.isArray(values) && values.every(Number.isFinite)
      ? values.map((n, i) => `${['X', 'Y', 'Z'][i]} ${Number(n).toFixed(0)}`).join(' · ') + ' cm' : t.states.unknown;
  for (const row of rows) {
    const suffix = rows.length > 1 ? ` · ${row.key}` : '';
    if (row.oneD && allowed('distance.cm') && !fields.some(f => f.key === 'distance.cm')) basic.items.push({
      key: `range-${row.key}`, label: (zh ? '目标距离' : 'Target distance') + suffix,
      value: row.quality === 'valid' && Number.isFinite(row.rangeCm) ? row.rangeCm + ' cm' : t.states[row.quality] || t.states.unknown,
    });
    if (!row.oneD && allowed('position.xy') && Array.isArray(row.local)) basic.items.push({
      key: `local-${row.key}`, label: (zh ? '雷达坐标' : 'Radar coordinates') + suffix,
      value: coordinate(row.local, row.quality),
      help: zh ? '目标在雷达自身坐标系中的位置' : 'Target position in the radar coordinate system',
    });
    if (Array.isArray(row.room)) enhanced.items.push({
      key: `room-${row.key}`, label: (zh ? '房间坐标' : 'Room coordinates') + suffix,
      value: coordinate(row.room, row.quality),
      help: zh ? '方向校准后的房间坐标' : 'Room coordinates after installation calibration',
    });
    if (typeof row.speedCmS === 'number') advanced.items.push({
      key: `speed-${row.key}`, label: (zh ? '目标速度' : 'Target speed') + suffix,
      value: row.quality === 'valid' ? `${row.speedCmS} cm/s` : t.states[row.quality] || t.states.unknown,
      help: zh ? '该目标本帧速度，0 是静止而不是缺失' : 'This target’s speed this frame; 0 is stationary, not missing',
    });
    if (['inside', 'outside'].includes(row.boundary)) enhanced.items.push({
      key: `boundary-${row.key}`, label: (zh ? '边界判断' : 'Boundary result') + suffix,
      value: row.quality !== 'valid' ? t.states[row.quality] || t.states.unknown
        : row.boundary === 'inside' ? (zh ? '边界内' : 'Inside') : (zh ? '边界外' : 'Outside'),
    });
  }
  const targets = capabilities.find(cap => cap.id === 'position.xy' && cap.supported !== false);
  if (targets?.max_targets > 1) advanced.items.unshift({
    key: 'target-count', label: zh ? '目标数量' : 'Target count',
    value: ['points', 'empty'].includes(reading.targets) ? String(rows.length) : t.states[reading.targets] || t.states.unknown,
    help: zh ? '当前帧目标数量，不是人数统计或持续身份' : 'Targets in this frame, not a person count or persistent identities',
  });
  return <div className="divide-y divide-slate-200 border-t border-slate-200 px-4 text-sm dark:divide-white/10 dark:border-white/10" data-testid="live-metrics">
    <GateBars gates={gates} model={model} radarLink={radarLink} reading={reading} zh={zh} />
    {groups.filter(group => group.items.length).map(group => <section key={group.id} className="py-4" data-testid={'metrics-' + group.id}>
      <h4 className="mb-3 text-xs font-semibold text-slate-500 dark:text-slate-400">{group.title}</h4>
      <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2 xl:grid-cols-3">
        {group.items.map(item => <div key={item.key} className="min-w-0" title={item.help}>
          <dt className="muted text-xs">{item.label}</dt>
          <dd className="mt-1 break-words text-base font-semibold tabular-nums">{item.value}</dd>
        </div>)}
      </dl>
    </section>)}
  </div>;
}
