import test from 'node:test';
import assert from 'node:assert/strict';
import { createClock } from '../src/protocol/clock.js';
import { link } from '../src/protocol/simulator.js';
import { ProtocolClient } from '../src/protocol/client.js';
import { ConsoleSession } from '../src/console/session.js';
import { gateSeriesView, validateRadarParamDraft } from '../src/console/live-metrics.js';

function createWiredSession(clock, profile, opts = {}) {
  const { device } = link(clock, { profile, ...opts });
  const snapshots = [];
  const transport = {
    write(b) { device.ingest(b); },
    onData(fn) { device.listeners = [fn]; },
    close() { device.disconnect(); },
  };
  const session = new ConsoleSession({
    clock,
    clientFactory: (t, clientOpts) => new ProtocolClient(t, { ...clientOpts, clock }),
    onChange: (snap) => { snapshots.push(snap); },
  });
  return { session, device, transport, snapshots };
}

test('gateSeriesView renders thresholds independently, keeps 0 as 0, fixed scale, single-sequence LD2420, and stale gates', () => {
  const thOnly = gateSeriesView({ move_threshold: [0, 50], still_threshold: [10, 0] }, 'LD2410B', 'healthy', true);
  assert.equal(thOnly.energyStatus, 'missing');
  assert.equal(thOnly.thresholdStatus, 'confirmed');
  assert.equal(thOnly.rows[0].move, null);
  assert.equal(thOnly.rows[0].moveTh, 0);
  assert.equal(thOnly.rows[1].stillTh, 0);

  const disabled = gateSeriesView({ engineering_mode: false, move_threshold: Array(14).fill(45) }, 'LD2412', 'healthy', true);
  assert.equal(disabled.energyStatus, 'disabled');
  assert.equal(disabled.scale, 100);

  const ld2420 = gateSeriesView({
    move: [0, 1, 255, 256, 1000, 65535],
    still: [999, 999],
    move_threshold: [500, 501, 502, 503, 504, 505],
    still_threshold: [300, 301, 302, 303, 304, 305],
  }, 'LD2420', 'healthy', true);
  assert.equal(ld2420.singleEnergy, true);
  assert.equal(ld2420.scale, 65535);
  assert.equal(ld2420.rows[0].move, 0);
  assert.equal(ld2420.rows[2].move, 255);
  assert.equal(ld2420.rows[3].move, 256);
  assert.equal(ld2420.rows[4].move, 1000);
  assert.equal(ld2420.rows[5].move, 65535);
  assert.equal(ld2420.rows[0].still, null);

  const stale = gateSeriesView({ move: [80, 90], still: [10, 20], move_threshold: [50, 50] }, 'LD2412', 'stale', true);
  assert.equal(stale.energyStatus, 'stale');
  assert.equal(stale.rows[0].move, null);
  assert.equal(stale.rows[0].moveTh, 50);
});

test('ConsoleSession handles LD2412 engineering mode and closed-loop params safely across models', async () => {
  const clock = createClock(1000);
  const { session, transport } = createWiredSession(clock, 'ld2412');
  const attached = await session.attach(transport);
  assert.equal(attached.ok, true);
  assert.equal(session.snapshot().radarEngineering.state, 'off');
  assert.equal(session.snapshot().radarEngineering.active, false);

  const engOn = await session.setRadarEngineering(true);
  assert.equal(engOn.ok, true);
  assert.equal(session.snapshot().radarEngineering.state, 'on');
  assert.equal(session.snapshot().radarEngineering.active, true);

  const wr = await session.setRadarParams({ min_gate: 2, max_gate: 10, unmanned_duration_s: 45 });
  assert.equal(wr.ok, true);
  assert.equal(session.snapshot().radarParams.values.min_gate, 2);
  assert.equal(session.snapshot().radarParams.values.unmanned_duration_s, 45);
  assert.equal(session.snapshot().radarOp.state, 'succeeded');

  clock.advance(1100);
  const engOff = await session.setRadarEngineering(false);
  assert.equal(engOff.ok, true);
  assert.equal(session.snapshot().radarEngineering.state, 'off');
  await session.stop();

  // Disconnect mid-write marks radarOp unknown and never replays on reconnect.
  const clock2 = createClock(2000);
  const w2 = createWiredSession(clock2, 'ld2410b', { autoCompleteRadarOps: false });
  await w2.session.attach(w2.transport);
  const pending = w2.session.setRadarParams({ max_moving_gate: 6 });
  clock2.advance(20);
  await w2.session.stop();
  const res = await pending;
  assert.equal(res.ok, false);
  assert.equal(w2.session.snapshot().radarOp.state, 'unknown');

  // Reattaching clears stale radarOp from previous device session
  clock2.advance(1100);
  const w3 = createWiredSession(clock2, 'ld2420');
  const a3 = await w2.session.attach(w3.transport);
  assert.equal(a3.ok, true);
  assert.equal(w2.session.snapshot().radarOp, null);
  assert.equal(w2.session.snapshot().radarParams.model, 'ld2420');
  await w2.session.stop();

  // Validation bounds per model
  assert.equal(validateRadarParamDraft('ld2412', { min_gate: 5, max_gate: 3, unmanned_duration_s: 30 }).ok, false);
  assert.equal(validateRadarParamDraft('ld2412', { min_gate: 1, max_gate: 12, unmanned_duration_s: 4 }).ok, false);
  assert.equal(validateRadarParamDraft('ld2410b', { max_moving_gate: 9 }).ok, false);
  assert.equal(validateRadarParamDraft('ld2420', {
    min_gate: 0, max_gate: 15, unmanned_duration_s: 60,
    move_threshold: Array(16).fill(65535), still_threshold: Array(16).fill(100000),
  }).ok, true);
  assert.equal(validateRadarParamDraft('ld2420', { move_threshold: Array(16).fill(-1) }).ok, false);
});
