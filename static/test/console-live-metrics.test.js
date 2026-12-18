import test from 'node:test';
import assert from 'node:assert/strict';
import { gateSeriesView, metricPresentation, signalLevel } from '../src/console/live-metrics.js';
import { consoleCopy } from '../src/console/copy.js';

test('friendly radar metrics retain zero, freshness and native/enhanced separation', () => {
  const show = (key, value, state = 'valid', language = 'zh', model = 'R60ABD1') => metricPresentation({key, value, state}, language, consoleCopy[language].states, model);
  assert.equal(show('breath_rate', 0).value, '0 次/分');
  assert.equal(show('breath_rate', 12).label, '呼吸频率');
  assert.equal(show('heart_rate', 70, 'valid', 'en').value, '70 bpm');
  assert.equal(show('breath_rate', 15, 'stale').value, consoleCopy.zh.states.stale);
  assert.equal(show('heart_rate', 80, 'unsupported').value, consoleCopy.zh.states.unsupported);
  assert.equal(show('distance.cm', null).value, consoleCopy.zh.states.unknown);
  assert.equal(show('diagnostics.local_z', 0).group, 'native');
  assert.equal(show('areas.occupancy', [true, false]).group, 'enhanced');
  assert.equal(show('areas.occupancy', [true, false]).value, '区域 1 · 有人 / 区域 2 · 无人');
  assert.equal(show('areas.occupancy', 5).value, '区域 1 · 有人 / 区域 2 · ' + consoleCopy.zh.states.unknown + ' / 区域 3 · 有人');
  assert.equal(metricPresentation({key:'areas.occupancy', value:5, state:'valid'}, 'zh', consoleCopy.zh.states, 'R60ABD1', 7).value, '区域 1 · 有人 / 区域 2 · 无人 / 区域 3 · 有人');
  assert.equal(metricPresentation({key:'areas.occupancy', value:1, state:'valid'}, 'zh', consoleCopy.zh.states, 'LD2412', 3).value, '近区域 · 有人 / 远区域 · 无人');
  assert.equal(show('areas.occupancy', 1, 'valid', 'zh', 'LD2412').value, '近区域 · 有人 / 远区域 · ' + consoleCopy.zh.states.unknown);
  assert.equal(show('motion.state', 1).value, '静止');
  assert.equal(show('motion.state', 1, 'valid', 'zh', 'OTHER').value, '1');
  assert.equal(show('custom.value', 0).group, 'extension');
});

test('Wi-Fi signal buckets include weak and unknown values', () => {
  assert.deepEqual([-40,-55,-56,-70,-71,-90,null,undefined,NaN].map(signalLevel), [3,3,2,2,1,1,0,0,0]);
});

test('LiveMetrics JSX renders changed thresholds, thresholds-only gates, zero values, and stale suppression', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { createServer } = await import('vite');
  const { fileURLToPath } = await import('node:url');
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    server: { middlewareMode: true, ws: false },
    appType: 'custom',
    logLevel: 'silent',
  });
  try {
    const { default: LiveMetrics } = await vite.ssrLoadModule('/src/console/LiveMetrics.jsx');
    const baseReading = { presence: 'present', targets: 'empty', vitals: 'none', vitalFields: [], live: true, historical: false };
    const html1 = renderToStaticMarkup(React.createElement(LiveMetrics, {
      reading: baseReading, rows: [], model: 'LD2410B', language: 'zh', t: consoleCopy.zh,
      gates: { move: [0, 20], still: [10, 0], move_threshold: [50, 50], still_threshold: [25, 25] },
      radarLink: 'healthy',
    }));
    const html2 = renderToStaticMarkup(React.createElement(LiveMetrics, {
      reading: baseReading, rows: [], model: 'LD2410B', language: 'zh', t: consoleCopy.zh,
      gates: { move: [0, 20], still: [10, 0], move_threshold: [77, 50], still_threshold: [25, 25] },
      radarLink: 'healthy',
    }));
    assert.notEqual(html1, html2);
    assert.match(html2, /0\/77/);

    const thOnly = renderToStaticMarkup(React.createElement(LiveMetrics, {
      reading: baseReading, rows: [], model: 'LD2412', language: 'zh', t: consoleCopy.zh,
      gates: { engineering_mode: false, move_threshold: [33, 44], still_threshold: [22, 11] },
      radarLink: 'healthy',
    }));
    assert.match(thOnly, /data-testid="gate-energy"/);
    assert.match(thOnly, /—\/33/);

    const stale = renderToStaticMarkup(React.createElement(LiveMetrics, {
      reading: { ...baseReading, live: false, historical: true }, rows: [], model: 'LD2412', language: 'zh', t: consoleCopy.zh,
      gates: { move: [88], still: [99], move_threshold: [33], still_threshold: [22] },
      radarLink: 'stale',
    }));
    assert.match(stale, /data-energy-state="stale"/);
    assert.doesNotMatch(stale, /88\/33/);
  } finally {
    await vite.close();
  }
});
