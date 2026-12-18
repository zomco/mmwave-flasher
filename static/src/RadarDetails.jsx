import React, { useId } from 'react';
import { radarVisual } from './radar-visual';
import { capabilityLines, textFor } from './catalog';

const degrees = angle => angle * Math.PI / 180;
const origin = [160, 216];
const path = points => points.map((p, i) => `${i ? 'L' : 'M'}${p.map(n => n.toFixed(2)).join(',')}`).join(' ');

// An oblique projection of an elliptical cone, not two stacked flat sectors.
// The base radii follow tan(half FOV); the complete scene is fitted to the viewport.
function Cone({ radar, drawing, t }) {
  const id = useId();
  const rx = Math.tan(degrees(drawing.horizontalFovDeg / 2));
  const rz = Math.tan(degrees(drawing.verticalFovDeg / 2));
  const project = (x, y, z) => [x * .82 + y * .7, x * .12 - y * 1.2 - z * .85];
  const base = Array.from({length: 73}, (_, i) => {
    const theta = i * Math.PI / 36;
    return project(rx * Math.cos(theta), 1, rz * Math.sin(theta));
  });
  const xs = [0, ...base.map(p => p[0])], ys = [0, ...base.map(p => p[1])];
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const scale = Math.min(260 / (maxX - minX), 180 / (maxY - minY));
  const fit = ([x, y]) => [160 + (x - (minX + maxX) / 2) * scale, 116 + (y - (minY + maxY) / 2) * scale];
  const apex = fit([0, 0]), center = fit(project(0, 1, 0));
  const rim = base.map(fit);
  const ringCount = Math.floor(drawing.rangeMaxM / drawing.rangeResolutionM);
  const stride = Math.max(1, Math.ceil(ringCount / 12));
  const rings = Array.from({length: Math.floor(ringCount / stride)}, (_, i) =>
    (i + 1) * stride * drawing.rangeResolutionM / drawing.rangeMaxM);
  const inset = fraction => rim.map(([x, y]) => [apex[0] + (x - apex[0]) * fraction, apex[1] + (y - apex[1]) * fraction]);
  return <svg viewBox="0 0 320 250" className="radar-spec-scene w-full" role="img" aria-label={t.specs.cone}
    data-shape="cone" data-range={drawing.rangeMaxM} data-angle={drawing.horizontalFovDeg}
    data-period-ms={drawing.reportIntervalMs} style={{'--scan-period': `${drawing.reportIntervalMs}ms`}}>
    <defs>
      <linearGradient id={`${id}-cone`} x1="0" y1="1" x2="1" y2="0">
        <stop stopColor="#059669" stopOpacity=".02"/><stop offset="1" stopColor="#10b981" stopOpacity=".25"/>
      </linearGradient>
      <pattern id={`${id}-grid`} width="20" height="20" patternUnits="userSpaceOnUse"><path d="M20 0H0V20" fill="none" stroke="currentColor" strokeOpacity=".06"/></pattern>
    </defs>
    <rect width="320" height="250" rx="12" fill={`url(#${id}-grid)`}/>
    <g fill={`url(#${id}-cone)`} stroke="currentColor" strokeOpacity=".12" strokeWidth=".5">
      {Array.from({length: 12}, (_, i) => <path key={i} d={`${path([apex, ...rim.slice(i * 6, i * 6 + 7)])} Z`}/>)}
    </g>
    <g fill="none" stroke="currentColor" strokeWidth=".8" strokeOpacity=".28">
      {rings.map(f => <path key={f} d={`${path(inset(f))} Z`}/>)}
      {[0, 18, 36, 54].map(i => <path key={i} d={path([apex, rim[i]])}/>)}
      <path d={path([apex, center])} strokeDasharray="3 4"/>
    </g>
    <path d={`${path(rim)} Z`} fill="currentColor" fillOpacity=".06" stroke="currentColor" strokeOpacity=".65"/>
    <path d={path(rim.slice(0, 37))} fill="none" stroke="currentColor" strokeDasharray="3 4" strokeOpacity=".5"/>
    <g className="radar-spec-scan" style={{transformOrigin: `${apex[0]}px ${apex[1]}px`}}>
      <path d={`${path(rim)} Z`} fill="currentColor" fillOpacity=".12" stroke="currentColor" strokeWidth="1.5"/>
    </g>
    <circle cx={apex[0]} cy={apex[1]} r="5" fill="currentColor"/>
    <circle cx={apex[0]} cy={apex[1]} r="10" fill="none" stroke="currentColor" strokeOpacity=".4"/>
    <text x="160" y="236" textAnchor="middle" fill="currentColor" fontSize="10">{radar.name} · 3D</text>
  </svg>;
}

function Fan({ radar, drawing, t }) {
  const id = useId();
  const half = drawing.horizontalFovDeg / 2;
  const radius = Math.min(174, 144 / Math.sin(degrees(half)), Math.max(65, drawing.rangeMaxM * 21));
  const point = (az, scale = 1) => {
    const a = degrees(az), r = radius * scale;
    return [origin[0] + Math.sin(a) * r, origin[1] - Math.cos(a) * r];
  };
  const arc = (scale = 1) => Array.from({ length: 41 }, (_, i) => point(-half + i * half / 20, scale));
  const top = arc();
  const fan = `${path([origin, ...top])} Z`;
  const ringCount = Math.floor(drawing.rangeMaxM / drawing.rangeResolutionM);
  const ringStride = Math.max(1, Math.ceil(ringCount / 24));
  const ringFractions = Array.from({ length: Math.floor(ringCount / ringStride) }, (_, i) =>
    (i + 1) * ringStride * drawing.rangeResolutionM / drawing.rangeMaxM);
  const rayCount = Math.floor(drawing.horizontalFovDeg / drawing.angularResolutionDeg);
  const rayStride = Math.max(1, Math.ceil(rayCount / 16));
  const rayAngles = Array.from({ length: Math.floor(rayCount / rayStride) + 1 }, (_, i) =>
    -half + i * rayStride * drawing.angularResolutionDeg);
  return <svg viewBox="0 0 320 250" className="radar-spec-scene w-full" role="img" aria-label={t.specs.fan}
    data-shape="fan" data-range={drawing.rangeMaxM} data-angle={drawing.horizontalFovDeg}
    data-period-ms={drawing.reportIntervalMs} style={{ '--scan-period': `${drawing.reportIntervalMs}ms` }}>
    <defs>
      <linearGradient id={`${id}-fill`} x1="0" y1="1" x2="0.5" y2="0"><stop stopColor="#059669" stopOpacity=".03"/><stop offset="1" stopColor="#10b981" stopOpacity=".22"/></linearGradient>
      <pattern id={`${id}-grid`} width="20" height="20" patternUnits="userSpaceOnUse"><path d="M20 0H0V20" fill="none" stroke="currentColor" strokeOpacity=".07"/></pattern>
    </defs>
    <rect width="320" height="250" rx="12" fill={`url(#${id}-grid)`}/>
    <path d={fan} fill={`url(#${id}-fill)`} stroke="currentColor" strokeOpacity=".65"/>
    <g fill="none" stroke="currentColor" strokeWidth=".75" strokeOpacity=".22">
      {ringFractions.map(fraction => <path key={fraction} d={path(arc(fraction))}/>)}
      {rayAngles.map(angle => <path key={angle} d={path([origin, point(angle)])}/>)}
    </g>
    <g className="radar-spec-scan" style={{ transformOrigin: `${origin[0]}px ${origin[1]}px` }}>
      <path d={path(top)} fill="none" stroke="currentColor" strokeOpacity=".6" strokeWidth="2"/>
    </g>
    <circle cx={origin[0]} cy={origin[1]} r="5" fill="currentColor"/>
    <circle cx={origin[0]} cy={origin[1]} r="10" fill="none" stroke="currentColor" strokeOpacity=".3"/>
    <text x="160" y="242" textAnchor="middle" fill="currentColor" fontSize="10">{radar.name}</text>
  </svg>;
}

export default function RadarDetails({ radar, language, t }) {
  const titleId = useId();
  const { known, drawing, assumed } = radarVisual(radar);
  const unknown = t.specs.unknown;
  const angle = value => value === null ? unknown : `±${value / 2}°`;
  const range = known.rangeMaxM === null ? unknown : known.rangeMinM !== null
    ? `${known.rangeMinM}–${known.rangeMaxM} m` : `≤ ${known.rangeMaxM} m`;
  const interval = known.reportIntervalMs === null ? unknown : known.reportIntervalMs >= 1000
    ? `${known.reportIntervalMs / 1000} s` : `${1000 / known.reportIntervalMs} Hz`;
  const specs = [
    [t.range, range],
    ...(known.coverageFovDeg !== null ? [[language === 'zh' ? '整体探测角' : 'Overall coverage', angle(known.coverageFovDeg)]] : []),
    [t.specs.horizontalAngle, angle(known.horizontalFovDeg)],
    [t.specs.verticalAngle, angle(known.verticalFovDeg)],
    [t.specs.rangeResolution, known.rangeResolutionM === null ? unknown : `${known.rangeResolutionM} m`],
    [t.specs.angleResolution, known.angularResolutionDeg === null ? unknown : `${known.angularResolutionDeg}°`],
    [t.specs.positionInterval, interval],
  ];
  return <section className="soft-surface p-4" aria-labelledby={titleId} data-testid="radar-specifications">
    <h3 id={titleId} className="text-sm font-semibold">{t.specs.title} · {radar.name}</h3>
    {radar.dimension === '2D' ? <Cone key={radar.id} radar={radar} drawing={drawing} t={t}/> : <Fan key={radar.id} radar={radar} drawing={drawing} t={t}/>}
    <p className="muted text-xs leading-5">{assumed.length ? t.specs.defaultSketch : t.specs.sketch}</p>
    <dl className="mt-4 grid grid-cols-2 gap-x-3 gap-y-3 text-sm">
      {specs.map(([label, value]) => <div key={label} className="min-w-0">
        <dt className="muted text-xs leading-5">{label}</dt>
        <dd className="mt-1 font-medium">{value}</dd>
      </div>)}
    </dl>
    {radar.detectionSummary && <p className="muted mt-3 text-xs leading-5">{textFor(radar.detectionSummary, language)}</p>}
    <ul className="mt-3 grid gap-1 text-xs leading-5" data-testid="radar-capabilities">
      {capabilityLines(radar, language).map((line) => <li key={line}>{line}</li>)}
    </ul>
    {radar.limitations && <p className="muted mt-2 text-xs leading-5">{textFor(radar.limitations, language)}</p>}
    <div className="mt-4 flex flex-wrap gap-4 border-t border-slate-200 pt-3 text-xs dark:border-white/10">
      {radar.specificationSource?.url && <a className="text-link" href={radar.specificationSource.url} target="_blank" rel="noreferrer">{t.specs.source} ↗</a>}
      <a className="text-link" href={radar.docs} target="_blank" rel="noreferrer">{t.docs} ↗</a>
    </div>
  </section>;
}
