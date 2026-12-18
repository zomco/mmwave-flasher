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
      gates: { sample_ms: 1000, move: [0, 20], still: [10, 0], move_threshold: [50, 50], still_threshold: [25, 25] },
      radarLink: 'healthy',
    }));
    const html2 = renderToStaticMarkup(React.createElement(LiveMetrics, {
      reading: baseReading, rows: [], model: 'LD2410B', language: 'zh', t: consoleCopy.zh,
      gates: { sample_ms: 1000, move: [0, 20], still: [10, 0], move_threshold: [77, 50], still_threshold: [25, 25] },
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

    const missingSampleMs = renderToStaticMarkup(React.createElement(LiveMetrics, {
      reading: baseReading, rows: [], model: 'LD2412', language: 'zh', t: consoleCopy.zh,
      gates: { sample_ms: null, engineering_mode: true, move: [77], still: [66], move_threshold: [33], still_threshold: [22] },
      radarLink: 'healthy',
    }));
    assert.match(missingSampleMs, /data-energy-state="unknown"/);
    assert.doesNotMatch(missingSampleMs, /77\/33/);
  } finally {
    await vite.close();
  }
});

test('R5-06 gate energy freshness requires valid sample_ms, expires on stale sample_ms or paused stream, and recovers without altering sleep', async () => {
  const { createClock } = await import('../src/protocol/clock.js');
  const { link } = await import('../src/protocol/simulator.js');
  const { ProtocolClient } = await import('../src/protocol/client.js');
  const { ConsoleSession } = await import('../src/console/session.js');

  assert.equal(gateSeriesView({ move: [50], move_threshold: [20] }, 'LD2412', 'healthy', true).energyStatus, 'unknown');
  assert.equal(gateSeriesView({ sample_ms: null, move: [50], move_threshold: [20] }, 'LD2412', 'healthy', true).rows[0].move, null);

  const clock = createClock(1000);
  const { device } = link(clock, { profile: 'ld2412' });
  const transport = {
    write(b) { device.ingest(b); },
    onData(fn) { device.listeners = [fn]; },
    close() { device.disconnect(); },
  };
  const session = new ConsoleSession({
    clock,
    clientFactory: (t, opts) => new ProtocolClient(t, { ...opts, clock }),
  });
  await session.attach(transport);

  const makeTel = (seq, at, gates) => ({
    source_seq: seq,
    sent_ms: at,
    presence: { value: true, quality: 'valid', sample_ms: at - 20 },
    targets_quality: 'valid',
    targets_ms: at - 20,
    targets: [{ id: 't0', range_cm: 120, position_quality: 'valid', position_ms: at - 20, boundary: 'not_applicable', speed_cm_s: null }],
    gates,
  });

  // 1) Normal live gates with valid sample_ms
  clock.advance(200);
  device.emitTelemetry(makeTel(1, clock.now(), {
    engineering_mode: true, move: [45, 10], still: [12, 5],
    move_threshold: [50, 50], still_threshold: [25, 25], sample_ms: clock.now(),
  }));
  clock.advance(150);
  let view = session.observationView();
  assert.equal(view.gates, 'valid');
  let gv = gateSeriesView(session.telemetry.gates, 'LD2412', 'healthy', view);
  assert.equal(gv.energyStatus, 'live');
  assert.equal(gv.rows[0].move, 45);

  // 2) Protocol online & presence fresh, but gates.sample_ms=100 is stale relative to sent_ms
  clock.advance(9000);
  device.emitTelemetry(makeTel(2, clock.now(), {
    engineering_mode: true, move: [91, 22], still: [33, 44],
    move_threshold: [50, 50], still_threshold: [25, 25], sample_ms: 100,
  }));
  clock.advance(150);
  view = session.observationView();
  assert.equal(view.live, true);
  assert.equal(view.presence, 'present');
  assert.equal(view.gates, 'stale');
  gv = gateSeriesView(session.telemetry.gates, 'LD2412', 'healthy', view);
  assert.equal(gv.energyStatus, 'stale');
  assert.equal(gv.rows[0].move, null);
  assert.equal(gv.rows[0].moveTh, 50);

  // 3) Sample missing sample_ms -> unknown, not live
  clock.advance(200);
  device.emitTelemetry(makeTel(3, clock.now(), { engineering_mode: true, move: [92, 23], sample_ms: null }));
  clock.advance(150);
  view = session.observationView();
  assert.equal(view.gates, 'unknown');
  assert.equal(gateSeriesView(session.telemetry.gates, 'LD2412', 'healthy', view).energyStatus, 'unknown');

  // 4) Fresh frame arrives -> live, then 9000ms stream pause expires gates -> stale
  clock.advance(200);
  const t4 = clock.now();
  device.emitTelemetry(makeTel(4, t4, { engineering_mode: true, move: [60, 15], still: [20, 8], sample_ms: t4 }));
  clock.advance(150);
  assert.equal(gateSeriesView(session.telemetry.gates, 'LD2412', 'healthy', session.observationView()).energyStatus, 'live');
  await session.client.ping(clock.now());
  clock.advance(4500);
  await session.client.ping(clock.now());
  clock.advance(4500);
  view = session.touchClock();
  assert.equal(view.live, true);
  assert.equal(view.gates, 'stale');
  assert.equal(gateSeriesView(session.telemetry.gates, 'LD2412', 'healthy', view).energyStatus, 'stale');
  assert.equal(gateSeriesView(session.telemetry.gates, 'LD2412', 'healthy', view).rows[0].move, null);

  // 5) Fresh sample restores live
  clock.advance(200);
  const t5 = clock.now();
  device.emitTelemetry(makeTel(5, t5, { engineering_mode: true, move: [35, 5], still: [10, 2], sample_ms: t5 }));
  clock.advance(150);
  assert.equal(gateSeriesView(session.telemetry.gates, 'LD2412', 'healthy', session.observationView()).energyStatus, 'live');
  await session.stop();
});
