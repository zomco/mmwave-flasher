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
    sample_ms: 1000,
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

test('R5-01/R5-04/R5-05 sparse gate diff, conflict detection, pending recovery, Wi-Fi isolation, JOB/STATUS verification and cross-device async safety', async () => {
  // 1) Vite SSR check of RadarParamsPanel exported diff/base/conflict helpers and unknown-state UI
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
    const mod = await vite.ssrLoadModule('/src/console/RadarParamsPanel.jsx');
    const RadarParamsPanel = mod.default;
    const { buildRadarParamsDiff, buildRadarParamsBase, findRadarParamsConflict, rebaseRadarDraft } = mod;
    const { presentation } = await import('../src/console/presentation.js');

    const init = {
      max_moving_gate: 8, max_still_gate: 8, unmanned_duration_s: 5,
      move_threshold: [50, 50, 50, 42, 50, 50, 50, 50, 50],
      still_threshold: [25, 25, 25, 25, 25, 25, 25, 25, 25],
    };
    const draft = { ...init, move_threshold: [50, 50, 50, 40, 50, 50, 50, 50, 50], still_threshold: [...init.still_threshold] };
    const diff = buildRadarParamsDiff(init, draft);
    assert.deepEqual(diff, { move_threshold: [null, null, null, 40, null, null, null, null, null] });
    assert.deepEqual(buildRadarParamsBase(init, diff), { move_threshold: [null, null, null, 42, null, null, null, null, null] });

    const draftZero = { ...init, move_threshold: [0, 50, 50, 42, 50, 50, 50, 50, 50], still_threshold: [...init.still_threshold] };
    assert.deepEqual(buildRadarParamsDiff(init, draftZero), { move_threshold: [0, null, null, null, null, null, null, null, null] });

    // External change on gate 5 does NOT conflict with editing gate 3; external change on gate 3 DOES conflict
    const extOther = { ...init, move_threshold: [50, 50, 50, 42, 50, 88, 50, 50, 50] };
    assert.deepEqual(findRadarParamsConflict(init, extOther, diff), []);
    const extSame = { ...init, move_threshold: [50, 50, 50, 45, 50, 50, 50, 50, 50] };
    assert.deepEqual(findRadarParamsConflict(init, extSame, diff), ['move_threshold[3]']);

    // R6-01 Req 9: new edits made while an async save is in flight survive verified save readback
    const submittedDraft = { ...init, move_threshold: [50, 50, 50, 37, 50, 50, 50, 50, 50] };
    const verifiedLoaded = { ...init, move_threshold: [50, 50, 50, 37, 50, 88, 50, 50, 50] };
    const concurrentDraft = { ...submittedDraft, max_moving_gate: 6, move_threshold: [50, 50, 50, 39, 50, 50, 50, 50, 50] };
    const rebased = rebaseRadarDraft(submittedDraft, verifiedLoaded, concurrentDraft);
    assert.equal(rebased.max_moving_gate, 6);
    assert.equal(rebased.move_threshold[3], 39);
    assert.equal(rebased.move_threshold[5], 88);

    const htmlUnknown = renderToStaticMarkup(React.createElement(RadarParamsPanel, {
      u: presentation.zh,
      session: {},
      locked: false,
      snap: {
        generation: 1,
        identity: { configured_model: 'ld2410b' },
        actions: [{ action_id: 'radar.params_read' }, { action_id: 'radar.params_set' }],
        radarParams: { supported: true, model: 'ld2410b', state: 'ready', values: init },
        radarOp: { actionId: 'radar.params_set', state: 'unknown', reason: 'disconnected_during_write' },
      },
    }));
    assert.match(htmlUnknown, /data-testid="radar-unknown-banner"/);
    assert.match(htmlUnknown, /核对结果/);
    assert.match(htmlUnknown, /放弃跟踪/);
  } finally {
    await vite.close();
  }

  // 2) Sparse write & REVISION_CONFLICT on simulator
  const clock = createClock(3000);
  const w1 = createWiredSession(clock, 'ld2410b');
  await w1.session.attach(w1.transport);
  const baseVals = structuredClone(w1.device.radarParams.values);
  w1.device.radarParams.values.move_threshold[5] = 88;
  const okSparse = await w1.session.setRadarParams({ move_threshold: [null, null, null, 40, null, null, null, null, null] }, baseVals);
  assert.equal(okSparse.ok, true);
  assert.equal(w1.session.snapshot().radarParams.values.move_threshold[3], 40);
  assert.equal(w1.session.snapshot().radarParams.values.move_threshold[5], 88);

  const staleConflict = await w1.session.setRadarParams(
    { move_threshold: [null, null, null, 33, null, null, null, null, null] },
    { ...baseVals, move_threshold: [50, 50, 50, 42, 50, 50, 50, 50, 50] },
  );
  assert.equal(staleConflict.ok, false);
  assert.equal(staleConflict.reason, 'REVISION_CONFLICT');

  // 3) Wi-Fi scan / follow / query must NOT touch radarOp
  w1.session.radarOp = { actionId: 'radar.params_set', state: 'failed', reason: 'simulated' };
  await w1.session.scanWifi();
  assert.equal(w1.session.snapshot().radarOp.reason, 'simulated');
  await w1.session.queryWifiTask();
  assert.equal(w1.session.snapshot().radarOp.reason, 'simulated');
  await w1.session.stop();

  // 4) Unverified JOB_GET result or STATUS_GET mismatch must NOT claim succeeded
  const clockU = createClock(4000);
  const wU = createWiredSession(clockU, 'ld2410b', { autoCompleteRadarOps: false });
  await wU.session.attach(wU.transport);
  const pUnv = wU.session.setRadarParams({ max_moving_gate: 7 });
  for (let i = 0; i < 6 && wU.device.activeJobs.size === 0; i += 1) await Promise.resolve();
  clockU.advance(10);
  const jobU = Array.from(wU.device.activeJobs.values())[0];
  assert.ok(jobU);
  wU.device.advanceJob(jobU.job_id, 'succeeded', { stage: 'done', result: { verified: false } });
  clockU.advance(250);
  const rUnv = await pUnv;
  assert.equal(rUnv.ok, false);
  assert.equal(rUnv.reason, 'unverified_result');
  assert.equal(wU.session.snapshot().radarOp.state, 'failed');

  // STATUS_GET returns old value (5 instead of 6) even if job claims verified -> fails status_readback_mismatch!
  clockU.advance(1100);
  const pMis = wU.session.setRadarParams({ max_moving_gate: 6 });
  for (let i = 0; i < 6 && wU.device.activeJobs.size === 0; i += 1) await Promise.resolve();
  clockU.advance(10);
  const jobM = Array.from(wU.device.activeJobs.values())[0];
  assert.ok(jobM);
  wU.device.advanceJob(jobM.job_id, 'succeeded', { stage: 'done', result: { verified: true, verification: 'readback' } });
  clockU.advance(250);
  const rMis = await pMis;
  assert.equal(rMis.ok, false);
  assert.equal(rMis.reason, 'status_readback_mismatch');
  assert.equal(wU.session.snapshot().radarOp.state, 'failed');
  await wU.session.stop();

  // 5) Reconnect SAME device preserves unknown & blocks save until recoverRadarOp / abandonRadarOp; switching device isolates async errors
  const clockR = createClock(5000);
  const sameId = 'same-ld2410b-id';
  const wR1 = createWiredSession(clockR, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: sameId } });
  await wR1.session.attach(wR1.transport);
  const inflight = wR1.session.setRadarParams({ max_moving_gate: 6 });
  for (let i = 0; i < 6 && wR1.device.activeJobs.size === 0; i += 1) await Promise.resolve();
  clockR.advance(20);
  await wR1.session.stop();
  const rStop = await inflight;
  assert.equal(rStop.unknown, true);
  assert.equal(wR1.session.snapshot().radarOp.state, 'unknown');

  // Reconnect same device & model -> pending unknown is retained and blocks overwrite
  clockR.advance(1100);
  const dSame = link(clockR, { profile: 'ld2410b', identity: { device_id: sameId } });
  dSame.device.radarParams.values.max_moving_gate = 6;
  const tSame = { write(b) { dSame.device.ingest(b); }, onData(fn) { dSame.device.listeners = [fn]; }, close() { dSame.device.disconnect(); } };
  await wR1.session.attach(tSame);
  assert.equal(wR1.session.snapshot().radarOp.state, 'unknown');
  const blocked = await wR1.session.setRadarParams({ max_moving_gate: 5 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'pending_radar_write');
  const rec = await wR1.session.recoverRadarOp();
  assert.equal(rec.ok, true);
  assert.equal(wR1.session.snapshot().radarOp.state, 'succeeded');
  await wR1.session.stop();

  // Disconnect mid-flight then immediately attach DIFFERENT device: stale async resolution never touches new device
  const dOld = createWiredSession(clockR, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: 'dev-old' } });
  const dNew = link(clockR, { profile: 'ld2420', identity: { device_id: 'dev-new' } });
  const tNew = { write(b) { dNew.device.ingest(b); }, onData(fn) { dNew.device.listeners = [fn]; }, close() { dNew.device.disconnect(); } };
  await dOld.session.attach(dOld.transport);
  const pLost = dOld.session.setRadarParams({ max_moving_gate: 6 });
  for (let i = 0; i < 6 && dOld.device.activeJobs.size === 0; i += 1) await Promise.resolve();
  clockR.advance(20);
  const pNewAttach = dOld.session.attach(tNew);
  clockR.advance(10);
  const [resLost, resNew] = await Promise.all([pLost, pNewAttach]);
  assert.equal(resLost.unknown, true);
  assert.equal(resNew.ok, true);
  assert.equal(dOld.session.snapshot().radarOp, null);
  await dOld.session.stop();
});

test('R6-01/R6-02/R6-03 consecutive saves, Counterexamples A-D, and strict cross-device async ownership', async () => {
  // R6-01: Consecutive sparse saves including 0 across models, and commit sequence updates only on verified write
  const clock1 = createClock(10000);
  const s1 = createWiredSession(clock1, 'ld2410b', { identity: { device_id: 'r601-10b' } });
  await s1.session.attach(s1.transport);
  s1.device.radarParams.values.move_threshold[5] = 88;
  for (const val of [37, 38, 0]) {
    const base = structuredClone(s1.device.radarParams.values);
    const diff = { move_threshold: Array.from({ length: 9 }, (_, i) => (i === 3 ? val : null)) };
    const r = await s1.session.setRadarParams(diff, base);
    assert.equal(r.ok, true);
    assert.equal(s1.device.radarParams.values.move_threshold[3], val);
    assert.equal(s1.device.radarParams.values.move_threshold[5], 88);
    assert.equal(s1.session.snapshot().lastCommittedRadarWrite?.values?.move_threshold?.[3], val);
    assert.equal(s1.session.snapshot().pendingRadarWrite, null);
    clock1.advance(1100);
  }
  await s1.session.stop();

  for (const [profile, patch, check] of [
    ['ld2410c', { still_threshold: [0, null, null, null, null, null, null, null, null] }, (v) => v.still_threshold[0] === 0],
    ['ld2412', { min_gate: 2, max_gate: 11, out_polarity: 0 }, (v) => v.min_gate === 2 && v.max_gate === 11 && v.out_polarity === 0],
    ['ld2420', { min_gate: 1, max_gate: 14, move_threshold: Array.from({ length: 16 }, (_, i) => (i === 2 ? 0 : null)) }, (v) => v.min_gate === 1 && v.move_threshold[2] === 0],
  ]) {
    const cm = createClock(15000);
    const wm = createWiredSession(cm, profile);
    await wm.session.attach(wm.transport);
    const baseM = structuredClone(wm.device.radarParams.values);
    const rm = await wm.session.setRadarParams(patch, baseM);
    assert.equal(rm.ok, true);
    assert.equal(check(wm.session.snapshot().radarParams.values), true);
    await wm.session.stop();
  }

  // R6-02 Counterexample A: disconnect after ACTION_START sent on wire BEFORE job_id response returns
  const clockA = createClock(20000);
  const devIdA = 'r602-counterexample-a';
  const simA = link(clockA, { profile: 'ld2410b', identity: { device_id: devIdA } }).device;
  assert.equal(simA.radarParams.values.max_moving_gate, 8);
  let sentActionStart = false;
  const { CODE } = await import('../src/protocol/limits.js');
  const origDispatchA = simA.dispatch.bind(simA);
  simA.dispatch = (frame, now) => {
    if (frame.code === CODE.ACTION_START) {
      sentActionStart = true;
      // Drop ACTION_START response after device receives the frame (before job_id returns)
      return null;
    }
    return origDispatchA(frame, now);
  };
  const transportA = {
    write(b) {
      simA.ingest(b);
    },
    onData(fn) { simA.listeners = [fn]; },
    close() { simA.disconnect(); },
  };
  const sessA = new ConsoleSession({
    clock: clockA,
    clientFactory: (t, clientOpts) => new ProtocolClient(t, { ...clientOpts, clock: clockA }),
  });
  await sessA.attach(transportA);
  const pendingA = sessA.setRadarParams({ max_moving_gate: 6 }, structuredClone(simA.radarParams.values));
  for (let i = 0; i < 6 && !sentActionStart; i += 1) await Promise.resolve();
  assert.equal(sentActionStart, true);
  assert.equal(sessA.snapshot().pendingRadarWrite?.jobId, null);
  assert.equal(sessA.snapshot().pendingRadarWrite?.expectedParams?.max_moving_gate, 6);
  await sessA.stop();
  const stopResA = await pendingA;
  assert.equal(stopResA.ok, false);
  assert.equal(stopResA.unknown, true);

  // Reconnect same Device A where max_moving_gate is STILL 8 -> recoverRadarOp MUST return mismatched (never ok:true)!
  clockA.advance(1100);
  const reA = createWiredSession(clockA, 'ld2410b', { identity: { device_id: devIdA } });
  assert.equal(reA.device.radarParams.values.max_moving_gate, 8);
  await sessA.attach(reA.transport);
  assert.equal(sessA.snapshot().pendingRadarWrite?.expectedParams?.max_moving_gate, 6);
  const recA = await sessA.recoverRadarOp();
  assert.equal(recA.ok, false);
  assert.equal(recA.matched, false);
  assert.equal(recA.reason, 'READBACK_MISMATCH');
  assert.equal(sessA.snapshot().radarOp.state, 'failed');
  assert.equal(sessA.snapshot().pendingRadarWrite, null);
  await sessA.stop();

  // Counterexample B: recoverRadarOp MUST reject stale cached values when radar_params.state !== 'ready'
  const clockB = createClock(30000);
  const devIdB = 'r602-counterexample-b';
  const b1 = createWiredSession(clockB, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: devIdB } });
  await b1.session.attach(b1.transport);
  const pB = b1.session.setRadarParams({ max_moving_gate: 6 }, structuredClone(b1.device.radarParams.values));
  for (let i = 0; i < 6 && b1.device.activeJobs.size === 0; i += 1) await Promise.resolve();
  clockB.advance(20);
  await b1.session.stop();
  await pB;

  clockB.advance(1100);
  const b2Sim = link(clockB, { profile: 'ld2410b', identity: { device_id: devIdB } }).device;
  // Stale values contain 6, BUT radar_params.state stays 'failed'!
  b2Sim.radarParams = { ...b2Sim.radarParams, state: 'failed', values: { ...b2Sim.radarParams.values, max_moving_gate: 6 } };
  const origApplyB = b2Sim.applyRadarAction.bind(b2Sim);
  b2Sim.applyRadarAction = (actionId, params, now) => {
    if (actionId === 'radar.params_read') {
      b2Sim.radarParams = { ...b2Sim.radarParams, state: 'failed', read_ms: now };
      return null;
    }
    return origApplyB(actionId, params, now);
  };
  await b1.session.attach({
    write(b) { b2Sim.ingest(b); },
    onData(fn) { b2Sim.listeners = [fn]; },
    close() { b2Sim.disconnect(); },
  });
  const recB = await b1.session.recoverRadarOp();
  assert.equal(recB.ok, false);
  assert.equal(recB.unknown, true);
  assert.equal(recB.reason, 'invalid_readback_status');
  assert.equal(b1.session.snapshot().pendingRadarWrite?.state, 'unknown');
  await b1.session.stop();

  // Counterexample C: JOB_GET must enforce non-null op_id & action_id, while params_read accepts verified:false
  const clockC = createClock(40000);
  const wC = createWiredSession(clockC, 'ld2410b', { autoCompleteRadarOps: true });
  await wC.session.attach(wC.transport);
  const readProdCompat = await wC.session.readRadarParams();
  assert.equal(readProdCompat.ok, true);
  assert.equal(readProdCompat.job.result.verified, false);
  assert.equal(readProdCompat.job.result.verification, 'none');

  const origJob = wC.device.job.bind(wC.device);
  let spoofNullOp = true;
  wC.device.job = (body) => {
    const res = origJob(body);
    if (spoofNullOp && res.action_id === 'radar.params_set') {
      return { ...res, op_id: null };
    }
    return res;
  };
  clockC.advance(1100);
  const pC = wC.session.setRadarParams({ max_moving_gate: 7 }, structuredClone(wC.device.radarParams.values));
  // Advance loop until 60 poll iterations exhaust or stop early; advance 60 * 220ms
  for (let i = 0; i < 65; i += 1) {
    clockC.advance(250);
    await Promise.resolve();
  }
  const rC = await pC;
  spoofNullOp = false;
  assert.equal(rC.ok, false);
  assert.equal(rC.unknown, true);
  assert.equal(rC.reason, 'job_identity_mismatch');
  assert.equal(wC.session.snapshot().pendingRadarWrite?.state, 'unknown');
  await wC.session.stop();

  // Counterexample D: params_read, eng_mode, Wi-Fi ops must NOT overwrite pendingRadarWrite
  const clockD = createClock(60000);
  const devIdD = 'r602-counterexample-d';
  const wD = createWiredSession(clockD, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: devIdD } });
  await wD.session.attach(wD.transport);
  const pD = wD.session.setRadarParams({ max_moving_gate: 6 }, structuredClone(wD.device.radarParams.values));
  for (let i = 0; i < 6 && wD.device.activeJobs.size === 0; i += 1) await Promise.resolve();
  clockD.advance(20);
  await wD.session.stop();
  await pD;

  clockD.advance(1100);
  const wD2 = link(clockD, { profile: 'ld2410b', identity: { device_id: devIdD } }).device;
  wD2.radarParams.values.max_moving_gate = 6;
  await wD.session.attach({
    write(b) { wD2.ingest(b); },
    onData(fn) { wD2.listeners = [fn]; },
    close() { wD2.disconnect(); },
  });
  assert.equal((await wD.session.readRadarParams()).ok, true);
  clockD.advance(1100);
  const engFailD = await wD.session.setRadarEngineering(true);
  assert.equal(engFailD.ok, false);
  assert.equal(engFailD.reason, 'UNSUPPORTED');
  clockD.advance(1100);
  await wD.session.scanWifi();
  // Even after params_read + failed eng_mode + wifi scan, pendingRadarWrite stays 'unknown' and blocks setRadarParams!
  assert.equal(wD.session.snapshot().pendingRadarWrite?.state, 'unknown');
  assert.equal(wD.session.snapshot().pendingRadarWrite?.expectedParams?.max_moving_gate, 6);
  const stillBlocked = await wD.session.setRadarParams({ max_moving_gate: 5 });
  assert.equal(stillBlocked.ok, false);
  assert.equal(stillBlocked.reason, 'pending_radar_write');
  const recD = await wD.session.recoverRadarOp();
  assert.equal(recD.ok, true);
  assert.equal(recD.matched, true);
  assert.equal(recD.reconciled, true);
  assert.equal(wD.session.snapshot().pendingRadarWrite, null);
  await wD.session.stop();

  // Counterexample D (LD2412): succeeding radar.eng_mode + radar.params_read still must NOT overwrite pendingRadarWrite
  clockD.advance(1100);
  const devIdD12 = 'r602-counterexample-d-12';
  const wD12 = createWiredSession(clockD, 'ld2412', { autoCompleteRadarOps: false, identity: { device_id: devIdD12 } });
  await wD12.session.attach(wD12.transport);
  const pD12 = wD12.session.setRadarParams({ min_gate: 2 }, structuredClone(wD12.device.radarParams.values));
  for (let i = 0; i < 6 && wD12.device.activeJobs.size === 0; i += 1) await Promise.resolve();
  clockD.advance(20);
  await wD12.session.stop();
  await pD12;
  clockD.advance(1100);
  const wD12b = link(clockD, { profile: 'ld2412', identity: { device_id: devIdD12 } }).device;
  wD12b.radarParams.values.min_gate = 2;
  await wD12.session.attach({
    write(b) { wD12b.ingest(b); },
    onData(fn) { wD12b.listeners = [fn]; },
    close() { wD12b.disconnect(); },
  });
  assert.equal((await wD12.session.setRadarEngineering(true)).ok, true);
  clockD.advance(1100);
  assert.equal((await wD12.session.readRadarParams()).ok, true);
  assert.equal(wD12.session.snapshot().pendingRadarWrite?.state, 'unknown');
  assert.equal((await wD12.session.setRadarParams({ min_gate: 3 })).reason, 'pending_radar_write');
  assert.equal((await wD12.session.recoverRadarOp()).ok, true);
  assert.equal(wD12.session.snapshot().pendingRadarWrite, null);
  await wD12.session.stop();

  // R6-03: 8 cross-device isolation & mid-recovery disconnect / stale resolution cases
  const clockX = createClock(80000);
  const idX1 = 'cross-dev-A';
  const idX2 = 'cross-dev-B';
  const xA = createWiredSession(clockX, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: idX1 } });
  await xA.session.attach(xA.transport);
  const xWrite = xA.session.setRadarParams({ max_moving_gate: 6 }, structuredClone(xA.device.radarParams.values));
  for (let i = 0; i < 6 && xA.device.activeJobs.size === 0; i += 1) await Promise.resolve();
  clockX.advance(20);
  await xA.session.stop();
  await xWrite;
  const keyA = `dev:${idX1}|ld2410b`;
  const pendingBeforeSwitch = structuredClone(xA.session.pendingRadarOps.get(keyA));
  assert.equal(pendingBeforeSwitch?.state, 'unknown');

  // Case 1 & 2: Same model (ld2410b), DIFFERENT device_id (dev B) -> no pending write shown, save & abandon on B never touch A!
  clockX.advance(1100);
  const xB = link(clockX, { profile: 'ld2410b', identity: { device_id: idX2 } }).device;
  await xA.session.attach({
    write(b) { xB.ingest(b); },
    onData(fn) { xB.listeners = [fn]; },
    close() { xB.disconnect(); },
  });
  assert.equal(xA.session.snapshot().pendingRadarWrite, null);
  assert.equal(xA.session.snapshot().radarOp, null);
  assert.equal((await xA.session.recoverRadarOp()).reason, 'no_pending_radar_op');
  assert.equal((await xA.session.setRadarParams({ max_moving_gate: 4 })).ok, true);
  xA.session.abandonRadarOp();
  assert.deepEqual(xA.session.pendingRadarOps.get(keyA), pendingBeforeSwitch);
  await xA.session.stop();

  // Case 3: Same device_id (dev A), DIFFERENT configured_model (ld2420) -> isolated by radarOpKey!
  clockX.advance(1100);
  const xA20 = link(clockX, { profile: 'ld2420', identity: { device_id: idX1 } }).device;
  await xA.session.attach({
    write(b) { xA20.ingest(b); },
    onData(fn) { xA20.listeners = [fn]; },
    close() { xA20.disconnect(); },
  });
  assert.equal(xA.session.snapshot().pendingRadarWrite, null);
  assert.deepEqual(xA.session.pendingRadarOps.get(keyA), pendingBeforeSwitch);
  await xA.session.stop();

  // Case 4 & 5: Disconnect mid-recoverRadarOp() on Device A, attach Device B immediately -> B stays unpolluted AND A keeps unknown & later recovers!
  clockX.advance(1100);
  const xA2 = link(clockX, { profile: 'ld2410b', identity: { device_id: idX1 }, autoCompleteRadarOps: false }).device;
  xA2.radarParams.values.max_moving_gate = 6;
  await xA.session.attach({
    write(b) { xA2.ingest(b); },
    onData(fn) { xA2.listeners = [fn]; },
    close() { xA2.disconnect(); },
  });
  assert.equal(xA.session.snapshot().pendingRadarWrite?.state, 'unknown');
  const midRec = xA.session.recoverRadarOp();
  for (let i = 0; i < 6 && xA2.activeJobs.size === 0; i += 1) await Promise.resolve();
  clockX.advance(20);
  const xB2 = link(clockX, { profile: 'ld2410b', identity: { device_id: idX2 } }).device;
  const attachB2 = xA.session.attach({
    write(b) { xB2.ingest(b); },
    onData(fn) { xB2.listeners = [fn]; },
    close() { xB2.disconnect(); },
  });
  clockX.advance(20);
  const [midRecRes, attachB2Res] = await Promise.all([midRec, attachB2]);
  assert.equal(midRecRes.ok, false);
  assert.equal(midRecRes.unknown, true);
  assert.equal(midRecRes.reason, 'session_changed');
  assert.equal(attachB2Res.ok, true);
  assert.equal(xA.session.snapshot().pendingRadarWrite, null);
  assert.equal(xA.session.snapshot().radarOp, null);
  assert.equal(xA.session.pendingRadarOps.get(keyA)?.state, 'unknown');
  await xA.session.stop();

  // Case 5 continued: Reconnect Device A -> recovers cleanly!
  clockX.advance(1100);
  const xA3 = link(clockX, { profile: 'ld2410b', identity: { device_id: idX1 } }).device;
  xA3.radarParams.values.max_moving_gate = 6;
  await xA.session.attach({
    write(b) { xA3.ingest(b); },
    onData(fn) { xA3.listeners = [fn]; },
    close() { xA3.disconnect(); },
  });
  const finRecA = await xA.session.recoverRadarOp();
  assert.equal(finRecA.ok, true);
  assert.equal(finRecA.matched, true);
  assert.equal(xA.session.pendingRadarOps.has(keyA), false);

  // Case 6: Corrupt/empty expectedParams must stay unknown, never matched:true
  xA.session.pendingRadarOps.set(keyA, {
    actionId: 'radar.params_set',
    opId: 'op-missing-exp',
    deviceKey: keyA,
    configuredModel: 'ld2410b',
    expectedParams: {},
    state: 'unknown',
    reason: 'legacy_missing',
  });
  const recMissing = await xA.session.recoverRadarOp();
  assert.equal(recMissing.ok, false);
  assert.equal(recMissing.unknown, true);
  assert.equal(recMissing.reason, 'missing_expected_params');
  await xA.session.stop();
});
