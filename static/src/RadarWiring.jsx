import React from 'react';
import { textFor } from './catalog';

export function radarConnections(radar) {
  const wiring = radar.wiring || {};
  return [
    { from: 'GPIO21 · TX', to: wiring.rxPin || 'RX', direction: '→', color: '#0891b2' },
    { from: 'GPIO20 · RX', to: wiring.txPin || 'TX', direction: '←', color: '#7c3aed' },
    { from: 'GND', to: wiring.gndPin || 'GND', direction: '↔', color: '#64748b' },
    { from: radar.power || '—', to: wiring.supplyPin || '—', direction: '→', color: radar.power === '3V3' ? '#d97706' : '#dc2626' },
  ];
}

export default function RadarWiring({ radar, language, compact = false }) {
  const zh = language === 'zh';
  const optional = radar.wiring?.optional || [];
  return <div data-testid="radar-wiring" className={compact ? 'mt-5 border-t border-slate-200 pt-4 dark:border-white/10' : ''}>
    <table className="wiring-table text-xs">
      <thead><tr><th>ESP32-C3</th><th>{radar.name}</th></tr></thead>
      <tbody>{radarConnections(radar).map(row => <tr key={row.from}>
        <td><span className="pin-dot" style={{background: row.color}}/>{row.from}</td>
        <td>{row.direction} {row.to}</td>
      </tr>)}</tbody>
    </table>
    {radar.wiring?.note && <p className="muted mt-2 text-xs leading-5">{textFor(radar.wiring.note, language)}</p>}
    {optional.length > 0 && <div className="mt-3 space-y-2" data-testid="optional-pins">
      <p className="muted text-xs">{zh ? '可选 / 预留引脚 · 默认悬空（不接）' : 'Optional / reserved · unconnected by default'}</p>
      {optional.map(item => <div key={item.pin} className="rounded-lg border border-dashed border-slate-300 p-2 text-xs dark:border-white/20">
        <span className="font-medium">{item.pin}</span><span className="muted float-right">{zh ? '悬空' : 'Unconnected'}</span>
        <p className="muted mt-1 leading-5">{textFor(item.description, language)}</p>
      </div>)}
    </div>}
    {compact && <details className="muted mt-3 text-xs leading-5">
      <summary className="cursor-pointer">{zh ? '供电与引脚依据' : 'Power and pin reference'}</summary>
      <p className="mt-2">{textFor(radar.powerNote, language)}</p>
      <p className="mt-2">{radar.wiring?.sourcePages}</p>
    </details>}
  </div>;
}
