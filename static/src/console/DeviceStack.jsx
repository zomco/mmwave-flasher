import React, { useId } from 'react';
import { stackStatus } from './presentation.js';

export default function DeviceStack({ snap, view, t, u, portPhase = 'idle' }) {
  const layers = stackStatus(snap,t,u,view);
  const gridId = useId();
  const connecting = portPhase === 'connecting' || snap.layers.protocol === 'handshake'
    || (snap.sessionLive && snap.layers.protocol === 'online' && !snap.telemetry);
  const pending = connecting ? layers.findIndex(layer => !layer.good) : -1;
  return <aside className="soft-surface min-w-0 self-start p-4" aria-label={u.stack} data-testid="device-stack">
    <h3 className="mb-3 text-sm font-semibold">{u.stack}</h3>
    <svg viewBox="0 0 260 430" className="device-stack-scene mx-auto w-full max-w-72" role="img" aria-label={layers.map(l => l.label+': '+l.value+(l.good ? ' · '+l.detail+(l.extra ? ' · '+l.extra : '') : '')).reverse().join(' · ')}>
      <defs><pattern id={gridId} width="20" height="20" patternUnits="userSpaceOnUse"><path d="M20 0 H0 V20" className="demo-grid-line" fill="none"/></pattern></defs>
      <rect width="260" height="430" fill={`url(#${gridId})`} opacity=".5"/>
      {[...layers].reverse().map((layer,i) => {
        const y = 12+i*104;
        const loading = pending === 3-i;
        const color = layer.good ? ['#059669','#0284c7','#8b5cf6','#c18a39'][i] : '#94a3b8';
        return <g key={layer.id} data-layer={layer.id} data-good={String(layer.good)} data-loading={String(loading)} className={layer.good ? 'stack-ready' : ''} style={{color, '--stack-delay': `${(3-i)*100}ms`}}>
          {i < 3 && <path d={`M120 ${y+104} V${y+93} m-3 3 3-3 3 3`} className={loading ? 'stack-flow' : ''} fill="none" stroke="currentColor" strokeWidth="1.5" opacity={layer.good || loading ? '.65' : '.15'}/>}
          <path d={`M10 ${y+12} L32 ${y} H250 L228 ${y+12} Z`} fill="currentColor" opacity=".16"/>
          <path d={`M228 ${y+12} L250 ${y} V${y+78} L228 ${y+90} Z`} fill="currentColor" opacity=".25"/>
          <rect x="10" y={y+12} width="218" height="78" rx="8" fill="currentColor" fillOpacity={layer.good ? '.12' : '.05'} stroke="currentColor" strokeOpacity=".4"/>
          {layer.good && <rect className="stack-arrival" x="10" y={y+12} width="218" height="78" rx="8" fill="none" stroke="currentColor" strokeWidth="2"/>}
          {loading && <rect className="stack-loading" x="10" y={y+12} width="218" height="78" rx="8" fill="none" stroke="currentColor" strokeWidth="2" pathLength="100" strokeDasharray="12 88"/>}
          <circle cx="28" cy={y+34} r="4" fill="currentColor"/>
          <text x="40" y={y+38} fill="currentColor" fontSize="13" fontWeight="600">{layer.label}</text>
          <foreignObject x="24" y={y+43} width="192" height="44"><div className="text-[11px] leading-4"><div className="truncate" title={layer.good ? layer.detail : layer.value}>{layer.good ? layer.detail : layer.value}</div>{layer.good && layer.extra && <div className="break-words text-[10px]">{layer.extra}</div>}</div></foreignObject>
        </g>;
      })}
    </svg>
  </aside>;
}
