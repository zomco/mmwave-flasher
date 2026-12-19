import test from 'node:test';
import assert from 'node:assert/strict';
import { createClock } from '../src/protocol/clock.js';
import { link } from '../src/protocol/simulator.js';
import { ProtocolClient } from '../src/protocol/client.js';
import { CODE, ERROR } from '../src/protocol/limits.js';
import { ConsoleSession } from '../src/console/session.js';
import { validateRadarReadback } from '../src/console/radar-readback.js';

function wiredDevice(clock, profile = 'ld2410b', opts = {}) {
  const { device } = link(clock, { profile, ...opts });
  const transport = {
    write(b) { device.ingest(b); },
    onData(fn) { device.listeners = [fn]; },
    close() { device.disconnect(); },
  };
  return { device, transport };
}

function createSession(clock) {
  return new ConsoleSession({
    clock,
    clientFactory: (transport, clientOpts) => new ProtocolClient(transport, { ...clientOpts, clock }),
  });
}

function pauseWait(session) {
  let resume;
  let reached;
  const ready = new Promise((resolve) => { reached = resolve; });
  const original = session.wait.bind(session);
  session.wait = (ms) => {
    if (ms !== 200) return original(ms);
    session.wait = original;
    reached();
    return new Promise((resolve) => { resume = resolve; });
  };
  return { ready, resume: () => resume() };
}

async function waitForActionStart(device, expectedCount = 1) {
  const countStarts = () => device.activeJobs.size + device.completedJobs.length;
  for (let i = 0; i < 20 && countStarts() < expectedCount; i += 1) {
    await Promise.resolve();
  }
  assert.ok(countStarts() >= expectedCount, `expected at least ${expectedCount} started jobs`);
}

test('R7-01 Scenarios A-G: late async write never resurrects cleared ops or overwrites newer writes', async (t) => {
  const devId = 'r701-ld2410b';

  // Scenario A: recoverRadarOp MATCH completes -> late W1 resumes -> pendingRadarWrite stays null -> W2 succeeds
  await t.test('Scenario A: recover MATCH then late W1', async () => {
    const clock = createClock(1000);
    const session = createSession(clock);
    const d1 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: devId } });
    await session.attach(d1.transport);
    const pWait1 = pauseWait(session);
    const w1 = session.setRadarParams({ max_moving_gate: 6 }, structuredClone(d1.device.radarParams.values));
    await pWait1.ready;
    await session.stop();

    clock.advance(1100);
    const d2 = wiredDevice(clock, 'ld2410b', { identity: { device_id: devId } });
    d2.device.radarParams.values.max_moving_gate = 6;
    await session.attach(d2.transport);
    const rec = await session.recoverRadarOp();
    assert.equal(rec.ok, true);
    assert.equal(rec.matched, true);
    assert.equal(session.snapshot().pendingRadarWrite, null);

    pWait1.resume();
    const w1Res = await w1;
    assert.equal(w1Res.ok, false);
    assert.equal(session.snapshot().pendingRadarWrite, null);
    assert.equal(session.snapshot().radarOp.state, 'succeeded');

    clock.advance(1100);
    const wNext = await session.setRadarParams({ max_moving_gate: 5 }, structuredClone(d2.device.radarParams.values));
    assert.equal(wNext.ok, true);
    assert.equal(d2.device.radarParams.values.max_moving_gate, 5);
    await session.stop();
  });

  // Scenario B: abandonRadarOp completes -> late W1 resumes -> pendingRadarWrite stays null, abandoned flag stays true -> re-read & next save succeed
  await t.test('Scenario B: abandon then late W1', async () => {
    const clock = createClock(10000);
    const session = createSession(clock);
    const d1 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: `${devId}-b` } });
    await session.attach(d1.transport);
    const pWait1 = pauseWait(session);
    const w1 = session.setRadarParams({ max_moving_gate: 6 }, structuredClone(d1.device.radarParams.values));
    await pWait1.ready;
    await session.stop();

    clock.advance(1100);
    const d2 = wiredDevice(clock, 'ld2410b', { identity: { device_id: `${devId}-b` } });
    await session.attach(d2.transport);
    assert.equal(session.abandonRadarOp().ok, true);
    assert.equal(session.snapshot().pendingRadarWrite, null);
    assert.equal(session.snapshot().radarAbandoned, true);

    pWait1.resume();
    await w1;
    assert.equal(session.snapshot().pendingRadarWrite, null);
    assert.equal(session.snapshot().radarAbandoned, true);
    assert.equal((await session.readRadarParams()).ok, true);
    assert.equal(session.snapshot().radarAbandoned, false);
    clock.advance(1100);
    assert.equal((await session.setRadarParams({ max_moving_gate: 5 }, structuredClone(d2.device.radarParams.values))).ok, true);
    await session.stop();
  });

  // Scenario C: recoverRadarOp READBACK_MISMATCH (expected 6, actual 8) -> late W1 cannot resurrect
  await t.test('Scenario C: recover mismatch then late W1', async () => {
    const clock = createClock(20000);
    const session = createSession(clock);
    const d1 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: `${devId}-c` } });
    await session.attach(d1.transport);
    const pWait1 = pauseWait(session);
    const w1 = session.setRadarParams({ max_moving_gate: 6 }, structuredClone(d1.device.radarParams.values));
    await pWait1.ready;
    await session.stop();

    clock.advance(1100);
    const d2 = wiredDevice(clock, 'ld2410b', { identity: { device_id: `${devId}-c` } });
    assert.equal(d2.device.radarParams.values.max_moving_gate, 8);
    await session.attach(d2.transport);
    const rec = await session.recoverRadarOp();
    assert.equal(rec.ok, false);
    assert.equal(rec.matched, false);
    assert.equal(rec.reason, 'READBACK_MISMATCH');
    assert.equal(session.snapshot().pendingRadarWrite, null);

    pWait1.resume();
    await w1;
    assert.equal(session.snapshot().pendingRadarWrite, null);
    assert.equal(session.snapshot().radarOp.state, 'failed');
    await session.stop();
  });

  // Scenario D (highest priority): W1 recovered -> W2 running (expected=5) paused -> late W1 resumes -> W2 MUST remain owner (expected=5), reconnect checks 5 against actual 6 -> READBACK_MISMATCH!
  await t.test('Scenario D: W1 recovered, W2 running, late W1 cannot overwrite W2', async () => {
    const clock = createClock(30000);
    const session = createSession(clock);
    const d1 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: `${devId}-d` } });
    await session.attach(d1.transport);
    const pWait1 = pauseWait(session);
    const w1 = session.setRadarParams({ max_moving_gate: 6 }, structuredClone(d1.device.radarParams.values));
    await pWait1.ready;
    await session.stop();

    clock.advance(1100);
    const d2 = wiredDevice(clock, 'ld2410b', { identity: { device_id: `${devId}-d` } });
    d2.device.radarParams.values.max_moving_gate = 6;
    await session.attach(d2.transport);
    const rec1 = await session.recoverRadarOp();
    assert.equal(rec1.ok, true);
    assert.equal(session.snapshot().pendingRadarWrite, null);

    d2.device.autoCompleteRadarOps = false;
    clock.advance(1100);
    const pWait2 = pauseWait(session);
    const w2 = session.setRadarParams({ max_moving_gate: 5 }, structuredClone(d2.device.radarParams.values));
    await pWait2.ready;
    const w2Snapshot = structuredClone(session.snapshot().pendingRadarWrite);
    assert.equal(w2Snapshot.expectedParams.max_moving_gate, 5);
    assert.equal(w2Snapshot.state, 'running');
    assert.ok(w2Snapshot.opId);
    assert.ok(w2Snapshot.jobId);

    // Late W1 resumes while W2 is actively running
    pWait1.resume();
    await w1;
    const afterLateW1 = session.snapshot().pendingRadarWrite;
    assert.equal(afterLateW1?.opId, w2Snapshot.opId);
    assert.equal(afterLateW1?.txSeq, w2Snapshot.txSeq);
    assert.equal(afterLateW1?.jobId, w2Snapshot.jobId);
    assert.equal(afterLateW1?.expectedParams?.max_moving_gate, 5);
    assert.equal(afterLateW1?.state, 'running');

    await session.stop();
    pWait2.resume();
    await w2;

    clock.advance(1100);
    const d3 = wiredDevice(clock, 'ld2410b', { identity: { device_id: `${devId}-d` } });
    d3.device.radarParams.values.max_moving_gate = 6;
    await session.attach(d3.transport);
    const pendingBeforeRec2 = session.snapshot().pendingRadarWrite;
    assert.equal(pendingBeforeRec2?.opId, w2Snapshot.opId);
    assert.equal(pendingBeforeRec2?.expectedParams?.max_moving_gate, 5);
    const rec2 = await session.recoverRadarOp();
    assert.equal(rec2.ok, false);
    assert.equal(rec2.matched, false);
    assert.equal(rec2.reason, 'READBACK_MISMATCH');
    assert.equal(session.snapshot().pendingRadarWrite, null);
    await session.stop();
  });

  // Scenario E: W1 abandoned -> W2 running (expected=5) paused -> late W1 cannot overwrite W2
  await t.test('Scenario E: W1 abandoned, W2 running, late W1 cannot overwrite W2', async () => {
    const clock = createClock(45000);
    const session = createSession(clock);
    const d1 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: `${devId}-e` } });
    await session.attach(d1.transport);
    const pWait1 = pauseWait(session);
    const w1 = session.setRadarParams({ max_moving_gate: 6 }, structuredClone(d1.device.radarParams.values));
    await pWait1.ready;
    await session.stop();

    clock.advance(1100);
    const d2 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: `${devId}-e` } });
    await session.attach(d2.transport);
    assert.equal(session.abandonRadarOp().ok, true);
    const pWait2 = pauseWait(session);
    const w2 = session.setRadarParams({ max_moving_gate: 5 }, structuredClone(d2.device.radarParams.values));
    await pWait2.ready;
    const w2OpId = session.snapshot().pendingRadarWrite.opId;

    pWait1.resume();
    await w1;
    assert.equal(session.snapshot().pendingRadarWrite?.opId, w2OpId);
    assert.equal(session.snapshot().pendingRadarWrite?.expectedParams?.max_moving_gate, 5);
    await session.stop();
    pWait2.resume();
    await w2;
  });

  // Scenario F: W2 unknown, W2 succeeded, and W2 failed states are all immune to late W1
  await t.test('Scenario F: W2 unknown/succeeded/failed immune to late W1', async () => {
    const clock = createClock(60000);
    const session = createSession(clock);
    const d1 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: `${devId}-f` } });
    await session.attach(d1.transport);
    const pWait1a = pauseWait(session);
    const w1a = session.setRadarParams({ max_moving_gate: 6 }, structuredClone(d1.device.radarParams.values));
    await pWait1a.ready;
    await session.stop();

    // Subcase F1: W2 unknown -> late W1a cannot overwrite W2
    clock.advance(1100);
    const d2 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: `${devId}-f` } });
    await session.attach(d2.transport);
    session.abandonRadarOp();
    const pWait2 = pauseWait(session);
    const w2 = session.setRadarParams({ max_moving_gate: 5 }, structuredClone(d2.device.radarParams.values));
    await pWait2.ready;
    const w2OpId = session.snapshot().pendingRadarWrite.opId;
    await session.stop(); // marks W2 unknown
    pWait2.resume();
    await w2;
    assert.equal(session.snapshot().pendingRadarWrite?.opId, w2OpId);
    assert.equal(session.snapshot().pendingRadarWrite?.state, 'unknown');
    pWait1a.resume();
    await w1a;
    assert.equal(session.snapshot().pendingRadarWrite?.opId, w2OpId);
    assert.equal(session.snapshot().pendingRadarWrite?.expectedParams?.max_moving_gate, 5);

    // Subcase F2: W2 succeeded cleanly -> late W1b cannot resurrect or clear lastCommittedRadarWrite
    clock.advance(1100);
    const d3 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: `${devId}-f` } });
    await session.attach(d3.transport);
    session.abandonRadarOp();
    const pWait1b = pauseWait(session);
    const w1b = session.setRadarParams({ max_moving_gate: 6 }, structuredClone(d3.device.radarParams.values));
    await pWait1b.ready;
    await session.stop();

    clock.advance(1100);
    const d4 = wiredDevice(clock, 'ld2410b', { identity: { device_id: `${devId}-f` } });
    await session.attach(d4.transport);
    session.abandonRadarOp();
    const w2ok = await session.setRadarParams({ max_moving_gate: 4 }, structuredClone(d4.device.radarParams.values));
    assert.equal(w2ok.ok, true);
    const commitBefore = session.snapshot().lastCommittedRadarWrite;
    pWait1b.resume();
    await w1b;
    assert.equal(session.snapshot().pendingRadarWrite, null);
    assert.equal(session.snapshot().lastCommittedRadarWrite?.opId, commitBefore.opId);
    assert.equal(session.snapshot().radarOp?.state, 'succeeded');

    // Subcase F3: W2 explicitly failed -> late W1c cannot resurrect
    clock.advance(1100);
    const d5 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: `${devId}-f` } });
    await session.attach(d5.transport);
    const pWait1c = pauseWait(session);
    const w1c = session.setRadarParams({ max_moving_gate: 6 }, structuredClone(d5.device.radarParams.values));
    await pWait1c.ready;
    await session.stop();

    clock.advance(1100);
    const d6 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: `${devId}-f` } });
    await session.attach(d6.transport);
    session.abandonRadarOp();
    const pWaitFail = pauseWait(session);
    const w2Fail = session.setRadarParams({ max_moving_gate: 4 }, structuredClone(d6.device.radarParams.values));
    await pWaitFail.ready;
    const jobFail = Array.from(d6.device.activeJobs.values())[0];
    d6.device.advanceJob(jobFail.job_id, 'failed', { stage: 'failed', error: { code: ERROR.VERIFY_FAILED, message: 'Rejected' } });
    pWaitFail.resume();
    const resFail = await w2Fail;
    assert.equal(resFail.ok, false);
    assert.equal(session.snapshot().radarOp?.state, 'failed');
    pWait1c.resume();
    await w1c;
    assert.equal(session.snapshot().pendingRadarWrite, null);
    assert.equal(session.snapshot().radarOp?.state, 'failed');
    await session.stop();
  });

  // Scenario G: ACTION_START reaches device, job_id reply delayed past stop+reconnect+recover/W2 -> late ACTION_START resolution cannot resurrect W1 or overwrite W2
  await t.test('Scenario G: delayed ACTION_START reply past stop+reconnect+W2', async () => {
    const clock = createClock(80000);
    let resolveDelayedActionStart;
    const heldReplyPromise = new Promise((resolve) => { resolveDelayedActionStart = resolve; });
    const d1 = wiredDevice(clock, 'ld2410b', { identity: { device_id: `${devId}-g` } });
    let delayedFirstWrite = true;
    const baseClientFactory = (transport, opts) => {
      const client = new ProtocolClient(transport, { ...opts, clock });
      const origReq = client.request.bind(client);
      client.request = (code, body, reqOpts) => {
        if (delayedFirstWrite && code === CODE.ACTION_START && body?.action_id === 'radar.params_set') {
          delayedFirstWrite = false;
          // Deliver ACTION_START bytes synchronously to device, then hold reply until explicitly resolved later
          origReq(code, body, reqOpts).catch(() => {});
          return heldReplyPromise;
        }
        return origReq(code, body, reqOpts);
      };
      return client;
    };
    const session = new ConsoleSession({ clock, clientFactory: baseClientFactory });
    await session.attach(d1.transport);
    const w1 = session.setRadarParams({ max_moving_gate: 6 }, structuredClone(d1.device.radarParams.values));
    await waitForActionStart(d1.device, 1);
    assert.equal(session.snapshot().pendingRadarWrite?.jobId, null);
    assert.equal(session.snapshot().pendingRadarWrite?.expectedParams?.max_moving_gate, 6);
    await session.stop();

    clock.advance(1100);
    const d2 = wiredDevice(clock, 'ld2410b', { identity: { device_id: `${devId}-g` } });
    d2.device.radarParams.values.max_moving_gate = 6;
    await session.attach(d2.transport);
    assert.equal((await session.recoverRadarOp()).ok, true);
    assert.equal(session.snapshot().pendingRadarWrite, null);

    d2.device.autoCompleteRadarOps = false;
    clock.advance(1100);
    const pWait2 = pauseWait(session);
    const w2 = session.setRadarParams({ max_moving_gate: 5 }, structuredClone(d2.device.radarParams.values));
    await pWait2.ready;
    const w2OpId = session.snapshot().pendingRadarWrite.opId;

    // Now late ACTION_START response finally resolves for dead W1!
    resolveDelayedActionStart({ json: { ok: true, result: { job_id: 'job-stale-g' } } });
    const w1Res = await w1;
    assert.equal(w1Res.ok, false);
    assert.equal(session.snapshot().pendingRadarWrite?.opId, w2OpId);
    assert.equal(session.snapshot().pendingRadarWrite?.expectedParams?.max_moving_gate, 5);
    await session.stop();
    pWait2.resume();
    await w2;
  });

  // Unsent write waiting on pace / rpc_inflight cleared before bytes leave never generates phantom unknown
  await t.test('Unsent write blocked by rpc_inflight never creates phantom unknown', async () => {
    const clock = createClock(95000);
    const session = createSession(clock);
    const d1 = wiredDevice(clock, 'ld2410b', { identity: { device_id: `${devId}-unsent` } });
    await session.attach(d1.transport);
    // Hold RPC slot with an unanswered ping so ACTION_START waits before sending bytes
    d1.device.faults.dropResponses = 1;
    const pingP = session.client.ping().catch(() => {});
    const unsentWrite = session.setRadarParams({ max_moving_gate: 6 }, structuredClone(d1.device.radarParams.values));
    await Promise.resolve();
    await session.stop();
    await pingP;
    const rUnsent = await unsentWrite;
    assert.equal(rUnsent.ok, false);
    assert.equal(session.snapshot().pendingRadarWrite, null);
  });
});

test('R7-02 Scenarios 1-14: readback freshness, uint32 wrap, reboot reset, field completeness, UI semantics & no auto-replay', async () => {
  async function setupPendingOnDevice(clockBase, devId, targetPatch, preBootId = null) {
    const clock = createClock(clockBase);
    const session = createSession(clock);
    const d1 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: devId } });
    if (preBootId) d1.device.bootId = preBootId;
    d1.device.radarParams.read_ms = 300;
    await session.attach(d1.transport);
    const w = session.setRadarParams(targetPatch, structuredClone(d1.device.radarParams.values));
    await waitForActionStart(d1.device, 1);
    clock.advance(20);
    await session.stop();
    await w;
    clock.advance(1100);
    return { clock, session, d1 };
  }

  function attachMockedReadDevice(clock, devId, bootId, initialReadMs, readPatchFn) {
    const w = wiredDevice(clock, 'ld2410b', { identity: { device_id: devId } });
    w.device.bootId = bootId;
    w.device.radarParams.read_ms = initialReadMs;
    const baseValidSnapshot = structuredClone(w.device.radarParams);
    const origApply = w.device.applyRadarAction.bind(w.device);
    let actionStartsSeen = 0;
    const origDispatch = w.device.dispatch.bind(w.device);
    w.device.dispatch = (frame, now) => {
      if (frame.code === CODE.ACTION_START && frame.json?.action_id === 'radar.params_set') actionStartsSeen += 1;
      return origDispatch(frame, now);
    };
    w.device.applyRadarAction = (id, prm, now) => {
      if (id === 'radar.params_read') {
        w.device.radarParams = readPatchFn(structuredClone(baseValidSnapshot), now);
        return null;
      }
      return origApply(id, prm, now);
    };
    return {
      ...w,
      getSetActionCount: () => actionStartsSeen,
    };
  }

  const targetGate6 = { max_moving_gate: 6 };
  const targetTh3 = { move_threshold: [null, null, null, 37, null, null, null, null, null] };

  // Scenarios 1-7: INDETERMINATE cases keep pendingRadarWrite intact, preserve protection, and never replay ACTION_START
  const indeterminateCases = [
    ['1_backward_read_ms_300_to_100', targetGate6, (rp) => ({ ...rp, state: 'ready', read_ms: 100, values: { ...rp.values, max_moving_gate: 6 } }), 'stale_readback_time'],
    ['2_null_read_ms', targetGate6, (rp) => ({ ...rp, state: 'ready', read_ms: null, values: { ...rp.values, max_moving_gate: 6 } }), 'missing_readback_time'],
    ['3_missing_read_ms', targetGate6, (rp) => { const c = { ...rp, state: 'ready', values: { ...rp.values, max_moving_gate: 6 } }; delete c.read_ms; return c; }, 'missing_readback_time'],
    ['4_missing_required_basic_field', targetGate6, (rp) => { const v = { ...rp.values }; delete v.max_moving_gate; return { ...rp, state: 'ready', read_ms: 400, values: v }; }, 'incomplete_readback_values'],
    ['5a_null_required_field', targetGate6, (rp) => ({ ...rp, state: 'ready', read_ms: 400, values: { ...rp.values, max_moving_gate: null } }), 'incomplete_readback_values'],
    ['5b_string_required_field', targetGate6, (rp) => ({ ...rp, state: 'ready', read_ms: 400, values: { ...rp.values, max_moving_gate: '6' } }), 'incomplete_readback_values'],
    ['5c_out_of_range_field', targetGate6, (rp) => ({ ...rp, state: 'ready', read_ms: 400, values: { ...rp.values, max_moving_gate: 9 } }), 'incomplete_readback_values'],
    ['6a_empty_threshold_array', targetTh3, (rp) => ({ ...rp, state: 'ready', read_ms: 400, values: { ...rp.values, move_threshold: [] } }), 'incomplete_readback_values'],
    ['6b_short_threshold_array', targetTh3, (rp) => ({ ...rp, state: 'ready', read_ms: 400, values: { ...rp.values, move_threshold: [50, 50, 50] } }), 'incomplete_readback_values'],
    ['7a_missing_target_gate_element', targetTh3, (rp) => { const m = [...rp.values.move_threshold]; m[3] = null; return { ...rp, state: 'ready', read_ms: 400, values: { ...rp.values, move_threshold: m } }; }, 'invalid_readback_values'],
    ['7b_invalid_target_gate_type', targetTh3, (rp) => { const m = [...rp.values.move_threshold]; m[3] = '37'; return { ...rp, state: 'ready', read_ms: 400, values: { ...rp.values, move_threshold: m } }; }, 'invalid_readback_values'],
  ];

  const BOOT_SAME = '11111111111111111111111111111111';
  const BOOT_ZERO = '22222222222222222222222222222222';
  const BOOT_DIFF = '33333333333333333333333333333333';
  const BOOT_ONE = '44444444444444444444444444444444';
  const BOOT_TWO = '55555555555555555555555555555555';
  const BOOT_WRAP = '66666666666666666666666666666666';

  for (const [name, patch, patchFn, expectedReason] of indeterminateCases) {
    const { clock, session } = await setupPendingOnDevice(120000, `r702-${name}`, patch, BOOT_SAME);
    let nextReadValid = false;
    const mock = attachMockedReadDevice(clock, `r702-${name}`, BOOT_SAME, 300, (rp) => {
      if (nextReadValid) {
        const vals = { ...rp.values, ...(patch.max_moving_gate != null ? { max_moving_gate: 6 } : {}) };
        if (patch.move_threshold) { vals.move_threshold = [...vals.move_threshold]; vals.move_threshold[3] = 37; }
        return { ...rp, state: 'ready', read_ms: 500, values: vals };
      }
      return patchFn(rp);
    });
    await session.attach(mock.transport);
    const snapBefore = session.snapshot().pendingRadarWrite;
    const recIndet = await session.recoverRadarOp();
    assert.equal(recIndet.ok, false, `${name} must not succeed`);
    assert.equal(recIndet.unknown, true, `${name} must stay unknown`);
    assert.equal(recIndet.indeterminate, true, `${name} must be indeterminate`);
    assert.equal(recIndet.reason, expectedReason, `${name} expected reason`);
    assert.equal(session.snapshot().pendingRadarWrite?.opId, snapBefore.opId, `${name} pendingRadarWrite retained`);
    assert.equal(session.snapshot().pendingRadarWrite?.state, 'unknown', `${name} pending stays unknown`);
    assert.equal(session.snapshot().radarOp?.state, 'unknown', `${name} UI radarOp stays unknown`);
    assert.equal((await session.setRadarParams({ max_moving_gate: 4 })).reason, 'pending_radar_write');
    assert.equal(mock.getSetActionCount(), 0, `${name} must not auto-replay ACTION_START`);

    // Scenario 13: After indeterminate readback, a subsequent valid readback clears protection cleanly!
    nextReadValid = true;
    clock.advance(1100);
    const recClear = await session.recoverRadarOp();
    assert.equal(recClear.ok, true, `${name} valid follow-up readback recovers`);
    assert.equal(recClear.matched, true);
    assert.equal(session.snapshot().pendingRadarWrite, null);
    assert.equal(session.snapshot().radarOp?.state, 'succeeded');
    assert.equal(session.snapshot().radarOp?.reconciled, true);
    await session.stop();
  }

  // Scenario 8: Valid fresh params with legitimate 0 value (e.g. move_threshold[3] = 0)
  {
    const { clock, session } = await setupPendingOnDevice(150000, 'r702-zero', { move_threshold: [null, null, null, 0, null, null, null, null, null] }, BOOT_ZERO);
    const mock = attachMockedReadDevice(clock, 'r702-zero', BOOT_ZERO, 300, (rp) => {
      const m = [...rp.values.move_threshold];
      m[3] = 0;
      return { ...rp, state: 'ready', read_ms: 450, values: { ...rp.values, move_threshold: m } };
    });
    await session.attach(mock.transport);
    const rec = await session.recoverRadarOp();
    assert.equal(rec.ok, true);
    assert.equal(rec.matched, true);
    assert.equal(rec.values.move_threshold[3], 0);
    await session.stop();
  }

  // Scenario 9: Fresh complete readback with DIFFERENT value -> MISMATCH clears protection & marks failed
  {
    const { clock, session } = await setupPendingOnDevice(160000, 'r702-diff', targetGate6, BOOT_DIFF);
    const mock = attachMockedReadDevice(clock, 'r702-diff', BOOT_DIFF, 300, (rp) => ({
      ...rp, state: 'ready', read_ms: 450, values: { ...rp.values, max_moving_gate: 8 },
    }));
    await session.attach(mock.transport);
    const rec = await session.recoverRadarOp();
    assert.equal(rec.ok, false);
    assert.equal(rec.matched, false);
    assert.equal(rec.reason, 'READBACK_MISMATCH');
    assert.equal(session.snapshot().pendingRadarWrite, null);
    assert.equal(session.snapshot().radarOp?.state, 'failed');
    await session.stop();
  }

  // Scenario 10 & 11: Device REBOOT resets boot_id and read_ms starts low (50000 -> 120) -> valid MATCH!
  {
    const clock = createClock(170000);
    const session = createSession(clock);
    const d1 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: 'r702-reboot' } });
    d1.device.bootId = BOOT_ONE;
    d1.device.radarParams.read_ms = 50000;
    await session.attach(d1.transport);
    const w = session.setRadarParams({ max_moving_gate: 6 }, structuredClone(d1.device.radarParams.values));
    await waitForActionStart(d1.device, 1);
    clock.advance(20);
    await session.stop();
    await w;

    clock.advance(1100);
    const mockReboot = attachMockedReadDevice(clock, 'r702-reboot', BOOT_TWO, 90, (rp) => ({
      ...rp, state: 'ready', read_ms: 120, values: { ...rp.values, max_moving_gate: 6 },
    }));
    await session.attach(mockReboot.transport);
    const rec = await session.recoverRadarOp();
    assert.equal(rec.ok, true);
    assert.equal(rec.matched, true);
    assert.equal(session.snapshot().pendingRadarWrite, null);
    await session.stop();
  }

  // Scenario 12: uint32 wraparound on same boot_id (0xFFFFFFF0 -> 100) -> valid MATCH!
  {
    const clock = createClock(180000);
    const session = createSession(clock);
    const d1 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: 'r702-wrap' } });
    d1.device.bootId = BOOT_WRAP;
    d1.device.radarParams.read_ms = 0xfffffff0;
    await session.attach(d1.transport);
    const w = session.setRadarParams({ max_moving_gate: 6 }, structuredClone(d1.device.radarParams.values));
    await waitForActionStart(d1.device, 1);
    clock.advance(20);
    await session.stop();
    await w;

    clock.advance(1100);
    const mockWrap = attachMockedReadDevice(clock, 'r702-wrap', BOOT_WRAP, 0xfffffff0, (rp) => ({
      ...rp, state: 'ready', read_ms: 100, values: { ...rp.values, max_moving_gate: 6 },
    }));
    await session.attach(mockWrap.transport);
    const rec = await session.recoverRadarOp();
    assert.equal(rec.ok, true);
    assert.equal(rec.matched, true);
    assert.equal(session.snapshot().pendingRadarWrite, null);
    await session.stop();
  }

  // Direct validateRadarReadback parity + equal read_ms on valid synchronous read + live setRadarParams INDETERMINATE guard
  {
    const clock = createClock(190000);
    const session = createSession(clock);
    const d1 = wiredDevice(clock, 'ld2410b', { identity: { device_id: 'r702-live' } });
    await session.attach(d1.transport);
    // Force STATUS_GET after live set to report null read_ms -> setRadarParams MUST enter INDETERMINATE unknown instead of succeeding!
    const origApply = d1.device.applyRadarAction.bind(d1.device);
    d1.device.applyRadarAction = (id, prm, now) => {
      const r = origApply(id, prm, now);
      if (id === 'radar.params_set') d1.device.radarParams.read_ms = null;
      return r;
    };
    const r = await session.setRadarParams({ max_moving_gate: 6 }, structuredClone(d1.device.radarParams.values));
    assert.equal(r.ok, false);
    assert.equal(r.unknown, true);
    assert.equal(r.indeterminate, true);
    assert.equal(r.reason, 'missing_readback_time');
    assert.equal(session.snapshot().pendingRadarWrite?.state, 'unknown');
    await session.stop();

    // Direct equal read_ms check on valid readJob passes; backward fails
    const baseVals = { max_moving_gate: 6, max_still_gate: 8, unmanned_duration_s: 5, move_threshold: Array(9).fill(50), still_threshold: Array(9).fill(25) };
    assert.equal(validateRadarReadback({
      status: { radar_params: { model: 'ld2410b', state: 'ready', read_ms: 300, values: baseVals } },
      expected: { max_moving_gate: 6 },
      configuredModel: 'ld2410b',
      baseline: { beforeReadMs: 300, prevReadMs: 300, prevBootId: 'b1', currentBootId: 'b1' },
      validReadJob: true,
    }).verdict, 'MATCH');
  }
});

test('R7-R1-01 Counterexample A parameterized across LD2410B/LD2410C/LD2412/LD2420 & Groups A/B/C/F/J', async (t) => {
  const MODELS = [
    { profile: 'ld2410b', field: 'max_moving_gate', actual: 8, target: 7 },
    { profile: 'ld2410c', field: 'max_moving_gate', actual: 8, target: 7 },
    { profile: 'ld2412', field: 'max_gate', actual: 12, target: 11 },
    { profile: 'ld2420', field: 'max_gate', actual: 12, target: 11 },
  ];

  for (const m of MODELS) {
    await t.test(`${m.profile}: repeated 200 and 250 never clear baseline 300; valid 400 resolves`, async () => {
      const clock = createClock(10000);
      const session = createSession(clock);
      const devId = `r7r1-a-${m.profile}`;
      const bootId = 'aaaa1111bbbb2222cccc3333dddd4444';

      const d1 = wiredDevice(clock, m.profile, { autoCompleteRadarOps: false, identity: { device_id: devId } });
      d1.device.bootId = bootId;
      d1.device.radarParams.values[m.field] = m.actual;
      d1.device.radarParams.read_ms = 100;
      await session.attach(d1.transport);
      const w = session.setRadarParams({ [m.field]: m.target }, structuredClone(d1.device.radarParams.values));
      await waitForActionStart(d1.device, 1);
      const originalPendingOpId = session.snapshot().pendingRadarWrite.opId;
      const originalPendingTxSeq = session.snapshot().pendingRadarWrite.txSeq;
      clock.advance(20);
      await session.stop();
      await w;

      clock.advance(1100);
      const d2 = wiredDevice(clock, m.profile, { identity: { device_id: devId } });
      d2.device.bootId = bootId;
      d2.device.radarParams.values[m.field] = m.actual;
      d2.device.radarParams.read_ms = 300;
      let statusOverride = null;
      const realStatus = d2.device.status.bind(d2.device);
      d2.device.status = (now) => {
        const body = structuredClone(realStatus(now));
        if (statusOverride) statusOverride(body);
        return body;
      };
      await session.attach(d2.transport);
      assert.equal(session.snapshot().status?.radar_params?.read_ms, 300);

      // Group A: repeat stale 200 twice (100 -> 300 -> 200 -> 200)
      statusOverride = (body) => {
        body.radar_params.state = 'ready';
        body.radar_params.read_ms = 200;
        body.radar_params.values[m.field] = m.target;
      };
      for (const round of [1, 2]) {
        const res = await session.recoverRadarOp();
        assert.equal(res.ok, false, `${m.profile} stale 200 round ${round} must fail`);
        assert.equal(res.unknown, true);
        assert.equal(res.indeterminate, true);
        assert.equal(res.reason, 'stale_readback_time');
        const p = session.snapshot().pendingRadarWrite;
        assert.equal(p?.opId, originalPendingOpId);
        assert.equal(p?.txSeq, originalPendingTxSeq);
        assert.equal(p?.expectedParams?.[m.field], m.target);
        assert.equal(p?.state, 'unknown');
        assert.equal(session.snapshot().status?.radar_params?.read_ms, 300);
        assert.equal(session.snapshot().status?.radar_params?.values?.[m.field], m.actual);
        assert.equal((await session.setRadarParams({ [m.field]: m.actual })).reason, 'pending_radar_write');
      }

      // Group B: higher stale 250 still < 300 baseline (100 -> 300 -> 200 -> 250)
      statusOverride = (body) => {
        body.radar_params.state = 'ready';
        body.radar_params.read_ms = 250;
        body.radar_params.values[m.field] = m.target;
      };
      const res250 = await session.recoverRadarOp();
      assert.equal(res250.ok, false);
      assert.equal(res250.indeterminate, true);
      assert.equal(res250.reason, 'stale_readback_time');
      assert.equal(session.snapshot().pendingRadarWrite?.opId, originalPendingOpId);
      assert.equal(session.snapshot().status?.radar_params?.read_ms, 300);

      // Group F (mismatch control): valid 400 with actual device value yields READBACK_MISMATCH
      statusOverride = (body) => {
        body.radar_params.state = 'ready';
        body.radar_params.read_ms = 400;
        body.radar_params.values[m.field] = m.actual;
      };
      const recMismatch = await session.recoverRadarOp();
      assert.equal(recMismatch.ok, false);
      assert.equal(recMismatch.matched, false);
      assert.equal(recMismatch.reason, 'READBACK_MISMATCH');
      assert.equal(session.snapshot().pendingRadarWrite, null);
      await session.stop();

      // Group F (match control): 100 -> write -> 300 -> 200 -> 400 (target) resolves MATCH
      clock.advance(1100);
      const d3 = wiredDevice(clock, m.profile, { autoCompleteRadarOps: false, identity: { device_id: `${devId}-ctrl` } });
      d3.device.bootId = bootId;
      d3.device.radarParams.values[m.field] = m.actual;
      d3.device.radarParams.read_ms = 100;
      await session.attach(d3.transport);
      const wCtrl = session.setRadarParams({ [m.field]: m.target }, structuredClone(d3.device.radarParams.values));
      await waitForActionStart(d3.device, 1);
      clock.advance(20);
      await session.stop();
      await wCtrl;

      clock.advance(1100);
      const d4 = wiredDevice(clock, m.profile, { identity: { device_id: `${devId}-ctrl` } });
      d4.device.bootId = bootId;
      d4.device.radarParams.values[m.field] = m.target;
      d4.device.radarParams.read_ms = 300;
      let ctrlMode = 'attach';
      const realStatus4 = d4.device.status.bind(d4.device);
      d4.device.status = (now) => {
        const body = structuredClone(realStatus4(now));
        if (ctrlMode === 'stale') {
          body.radar_params.state = 'ready';
          body.radar_params.read_ms = 200;
        } else if (ctrlMode === 'match') {
          body.radar_params.state = 'ready';
          body.radar_params.read_ms = 400;
          body.radar_params.values[m.field] = m.target;
        }
        return body;
      };
      await session.attach(d4.transport);
      ctrlMode = 'stale';
      assert.equal((await session.recoverRadarOp()).reason, 'stale_readback_time');
      ctrlMode = 'match';
      const recMatch = await session.recoverRadarOp();
      assert.equal(recMatch.ok, true);
      assert.equal(recMatch.matched, true);
      assert.equal(recMatch.reconciled, true);
      assert.equal(session.snapshot().pendingRadarWrite, null);
      await session.stop();
    });
  }
});

test('R7-R1-01 Counterexample B & Groups C/D/E/G/H/I/J: STATUS_CHANGED interleaving, invalid isolation, auxiliary reads, reboot, wrap, switch & non-polluting status updates', async (t) => {
  await t.test('Counterexample B & Group D: STATUS_CHANGED(9104) before stale STATUS_GET(200) keeps 9104 and preserves other status fields', async () => {
    const clock = createClock(1000);
    const session = createSession(clock);
    const bootId = 'bbbb1111222233334444555566667777';
    const devId = 'r7r1-b-interleave';

    const d1 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: devId } });
    d1.device.bootId = bootId;
    d1.device.radarParams.values.max_moving_gate = 8;
    d1.device.radarParams.read_ms = 100;
    await session.attach(d1.transport);
    const w = session.setRadarParams({ max_moving_gate: 7 }, structuredClone(d1.device.radarParams.values));
    await waitForActionStart(d1.device, 1);
    const pendingOpId = session.snapshot().pendingRadarWrite.opId;
    clock.advance(20);
    await session.stop();
    await w;

    clock.advance(500);
    const d2 = wiredDevice(clock, 'ld2410b', { identity: { device_id: devId } });
    d2.device.bootId = bootId;
    d2.device.radarParams.values.max_moving_gate = 8;
    d2.device.radarParams.read_ms = 100;
    await session.attach(d2.transport);

    let step = 'normal';
    const realStatus = d2.device.status.bind(d2.device);
    d2.device.status = (now) => {
      const body = structuredClone(realStatus(now));
      if (step === 'interleave') {
        body.radar_params.state = 'ready';
        body.radar_params.read_ms = 200;
        body.radar_params.values.max_moving_gate = 7;
        body.radar_link = 'healthy';
        body.radar_firmware_version = 'V2.05.99999999';
        body.radar_engineering = { supported: false, active: true, state: 'always_on', last_error: null, updated_ms: 9104 };
        body.wifi = { ...body.wifi, state: 'connected', ssid: 'LabNet', ip: '192.168.1.50' };
      } else if (step === 'fresh') {
        body.radar_params.state = 'ready';
        body.radar_params.read_ms = 9200;
        body.radar_params.values.max_moving_gate = 8;
      }
      return body;
    };

    step = 'interleave';
    d2.device.autoCompleteRadarOps = false;
    const pWait = pauseWait(session);
    const recP = session.recoverRadarOp();
    await pWait.ready;
    // Open a fresh 1s status event window while recoverRadarOp's radar.params_read is in-flight,
    // genuinely deliver STATUS_CHANGED(9104, gate=8), then complete radar.params_read and return stale STATUS_GET(200, gate=7).
    clock.advance(1100);
    const ev = structuredClone(realStatus(clock.now()));
    ev.radar_params.state = 'ready';
    ev.radar_params.read_ms = 9104;
    ev.radar_params.values.max_moving_gate = 8;
    d2.device.offerEvent(CODE.STATUS_CHANGED, ev);
    d2.device.releaseEvents(clock.now());
    const readJob = Array.from(d2.device.activeJobs.values())[0];
    d2.device.advanceJob(readJob.job_id, 'succeeded', { stage: 'done', result: { verified: false, verification: 'none' } });
    pWait.resume();
    const rec = await recP;
    assert.equal(rec.ok, false);
    assert.equal(rec.unknown, true);
    assert.equal(rec.indeterminate, true);
    assert.equal(rec.reason, 'stale_readback_time');
    assert.equal(session.snapshot().pendingRadarWrite?.opId, pendingOpId);
    assert.equal(session.snapshot().pendingRadarWrite?.state, 'unknown');
    // Trusted radar_params stays 9104 (gate=8) while non-radar fields in same STATUS_GET still update!
    assert.equal(session.snapshot().status?.radar_params?.read_ms, 9104);
    assert.equal(session.snapshot().status?.radar_params?.values?.max_moving_gate, 8);
    assert.equal(session.snapshot().status?.wifi?.ssid, 'LabNet');
    assert.equal(session.snapshot().identity?.radar_firmware_version, 'V2.05.99999999');

    step = 'fresh';
    d2.device.autoCompleteRadarOps = true;
    const mismatch = await session.recoverRadarOp();
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.matched, false);
    assert.equal(mismatch.reason, 'READBACK_MISMATCH');
    assert.equal(session.snapshot().pendingRadarWrite, null);
    await session.stop();
  });

  await t.test('Group C & VIII.14: invalid snapshots (null/missing field/failed) neither lower 300 baseline nor substitute cached 300 as success', async () => {
    const clock = createClock(30000);
    const session = createSession(clock);
    const bootId = 'cccc1111222233334444555566667777';
    const devId = 'r7r1-c-invalid';

    const d1 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: devId } });
    d1.device.bootId = bootId;
    d1.device.radarParams.values.max_moving_gate = 8;
    d1.device.radarParams.read_ms = 100;
    await session.attach(d1.transport);
    const w = session.setRadarParams({ max_moving_gate: 7 }, structuredClone(d1.device.radarParams.values));
    await waitForActionStart(d1.device, 1);
    clock.advance(20);
    await session.stop();
    await w;

    clock.advance(1100);
    const d2 = wiredDevice(clock, 'ld2410b', { identity: { device_id: devId } });
    d2.device.bootId = bootId;
    d2.device.radarParams.values.max_moving_gate = 8;
    d2.device.radarParams.read_ms = 300;
    let mode = 'attach';
    const realStatus = d2.device.status.bind(d2.device);
    d2.device.status = (now) => {
      const body = structuredClone(realStatus(now));
      if (mode === 'null_ms') {
        body.radar_params.state = 'ready';
        body.radar_params.read_ms = null;
        body.radar_params.values.max_moving_gate = 7;
      } else if (mode === 'missing_field') {
        body.radar_params.state = 'ready';
        body.radar_params.read_ms = 350;
        delete body.radar_params.values.max_moving_gate;
      } else if (mode === 'failed_state') {
        body.radar_params.state = 'failed';
        body.radar_params.read_ms = 360;
        body.radar_params.values.max_moving_gate = 7;
      } else if (mode === 'stale_200') {
        body.radar_params.state = 'ready';
        body.radar_params.read_ms = 200;
        body.radar_params.values.max_moving_gate = 7;
      }
      return body;
    };
    await session.attach(d2.transport);

    for (const bad of ['null_ms', 'missing_field', 'failed_state']) {
      mode = bad;
      const rBad = await session.recoverRadarOp();
      assert.equal(rBad.ok, false, `${bad} must not succeed`);
      assert.equal(rBad.indeterminate, true);
      assert.ok(session.snapshot().pendingRadarWrite);
      assert.equal(session.snapshot().status?.radar_params?.read_ms, 300);

      mode = 'stale_200';
      const rStale = await session.recoverRadarOp();
      assert.equal(rStale.ok, false, `${bad} followed by 200 must stay rejected against 300`);
      assert.equal(rStale.reason, 'stale_readback_time');
      assert.equal(session.snapshot().status?.radar_params?.read_ms, 300);
    }

    // Rule VIII.14: even if cached trusted snapshot on device had target=7 at read_ms=300, a null-read_ms recover MUST NOT reuse cached 300 as success
    await session.abandonRadarOp();
    clock.advance(1100);
    const d3 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: `${devId}-cache` } });
    d3.device.bootId = bootId;
    d3.device.radarParams.values.max_moving_gate = 8;
    d3.device.radarParams.read_ms = 100;
    await session.attach(d3.transport);
    const w2 = session.setRadarParams({ max_moving_gate: 7 }, structuredClone(d3.device.radarParams.values));
    await waitForActionStart(d3.device, 1);
    clock.advance(20);
    await session.stop();
    await w2;

    clock.advance(1100);
    const d4 = wiredDevice(clock, 'ld2410b', { identity: { device_id: `${devId}-cache` } });
    d4.device.bootId = bootId;
    d4.device.radarParams.values.max_moving_gate = 7;
    d4.device.radarParams.read_ms = 300;
    let injectNullAfterAttach = false;
    const realStatus4 = d4.device.status.bind(d4.device);
    d4.device.status = (now) => {
      const body = structuredClone(realStatus4(now));
      if (injectNullAfterAttach) {
        body.radar_params.state = 'ready';
        body.radar_params.read_ms = null;
        body.radar_params.values.max_moving_gate = 7;
      }
      return body;
    };
    await session.attach(d4.transport); // caches trusted 300 (gate=7)
    injectNullAfterAttach = true;
    const recNull = await session.recoverRadarOp();
    assert.equal(recNull.ok, false);
    assert.equal(recNull.indeterminate, true);
    assert.equal(recNull.reason, 'missing_readback_time');
    assert.ok(session.snapshot().pendingRadarWrite);
    await session.stop();
  });

  await t.test('Group E & Invariant VIII.3: normal read/refreshStatus/refreshHardware/STATUS_CHANGED/same-boot reconnect cannot downgrade 300 baseline', async () => {
    const clock = createClock(60000);
    const session = createSession(clock);
    const bootId = 'eeee1111222233334444555566667777';
    const devId = 'r7r1-e-aux';

    const d1 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: devId } });
    d1.device.bootId = bootId;
    d1.device.radarParams.values.max_moving_gate = 8;
    d1.device.radarParams.read_ms = 100;
    await session.attach(d1.transport);
    const w = session.setRadarParams({ max_moving_gate: 7 }, structuredClone(d1.device.radarParams.values));
    await waitForActionStart(d1.device, 1);
    clock.advance(20);
    await session.stop();
    await w;

    clock.advance(1100);
    const d2 = wiredDevice(clock, 'ld2410b', { identity: { device_id: devId } });
    d2.device.bootId = bootId;
    d2.device.radarParams.values.max_moving_gate = 8;
    d2.device.radarParams.read_ms = 300;
    let stale200 = false;
    const realStatus = d2.device.status.bind(d2.device);
    d2.device.status = (now) => {
      const body = structuredClone(realStatus(now));
      if (stale200) {
        body.radar_params.state = 'ready';
        body.radar_params.read_ms = 200;
        body.radar_params.values.max_moving_gate = 7;
      }
      return body;
    };
    await session.attach(d2.transport); // establishes trusted 300 on (devId, bootId)

    stale200 = true;
    await session.readRadarParams();
    await session.refreshStatus();
    await session.refreshHardware();
    const staleEv = structuredClone(realStatus(clock.now()));
    staleEv.radar_params.read_ms = 200;
    staleEv.radar_params.values.max_moving_gate = 7;
    d2.device.offerEvent(CODE.STATUS_CHANGED, staleEv);
    d2.device.releaseEvents(clock.now());
    await Promise.resolve();
    assert.equal(session.snapshot().status?.radar_params?.read_ms, 300);

    // Same-boot disconnect + reconnect receiving stale 200 at attach must STILL keep 300 baseline!
    await session.stop();
    clock.advance(1100);
    const d3 = wiredDevice(clock, 'ld2410b', { identity: { device_id: devId } });
    d3.device.bootId = bootId;
    const realStatus3 = d3.device.status.bind(d3.device);
    d3.device.status = (now) => {
      const body = structuredClone(realStatus3(now));
      body.radar_params.state = 'ready';
      body.radar_params.read_ms = 200;
      body.radar_params.values.max_moving_gate = 7;
      return body;
    };
    await session.attach(d3.transport);
    const recAfterReconnect = await session.recoverRadarOp();
    assert.equal(recAfterReconnect.ok, false);
    assert.equal(recAfterReconnect.reason, 'stale_readback_time');
    assert.ok(session.snapshot().pendingRadarWrite);
    await session.stop();
  });

  await t.test('Groups G/H/I/J: reboot (50000->120), uint32 wrap (0xFFFFFFF0->100), device switch isolation & zero-value sparse writes', async () => {
    const clock = createClock(90000);
    const session = createSession(clock);
    const bootA1 = 'aaaa0000000000000000000000000001';
    const bootA2 = 'aaaa0000000000000000000000000002';
    const bootB = 'bbbb0000000000000000000000000001';

    // Device A at read_ms = 50000 -> pending write
    const dA1 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: 'r7r1-dev-a' } });
    dA1.device.bootId = bootA1;
    dA1.device.radarParams.read_ms = 50000;
    await session.attach(dA1.transport);
    const wA = session.setRadarParams({ max_moving_gate: 7 }, structuredClone(dA1.device.radarParams.values));
    await waitForActionStart(dA1.device, 1);
    clock.advance(20);
    await session.stop();
    await wA;

    // Group I: Device B attaches with lower read_ms = 120 -> unaffected by Device A's 50000!
    clock.advance(1100);
    const dB = wiredDevice(clock, 'ld2410b', { identity: { device_id: 'r7r1-dev-b' } });
    dB.device.bootId = bootB;
    dB.device.radarParams.read_ms = 120;
    await session.attach(dB.transport);
    assert.equal(session.snapshot().pendingRadarWrite, null);
    assert.equal(session.snapshot().status?.radar_params?.read_ms, 120);
    // Group J: sparse write preserving zero value on Device B
    const bSave = await session.setRadarParams(
      { move_threshold: [null, null, null, 0, null, null, null, null, null] },
      structuredClone(dB.device.radarParams.values),
    );
    assert.equal(bSave.ok, true);
    assert.equal(dB.device.radarParams.values.move_threshold[3], 0);
    await session.stop();

    // Group G: Reconnect Device A after REBOOT (bootA2, read_ms = 120, gate = 7) -> succeeds!
    clock.advance(1100);
    const dA2 = wiredDevice(clock, 'ld2410b', { identity: { device_id: 'r7r1-dev-a' } });
    dA2.device.bootId = bootA2;
    dA2.device.radarParams.read_ms = 120;
    dA2.device.radarParams.values.max_moving_gate = 7;
    await session.attach(dA2.transport);
    assert.ok(session.snapshot().pendingRadarWrite);
    const recReboot = await session.recoverRadarOp();
    assert.equal(recReboot.ok, true);
    assert.equal(recReboot.matched, true);
    assert.equal(session.snapshot().pendingRadarWrite, null);

    // Group H: Same-boot uint32 wraparound (0xFFFFFFF0 -> 100) succeeds!
    dA2.device.autoCompleteRadarOps = false;
    dA2.device.radarParams.read_ms = 0xfffffff0;
    await session.refreshStatus();
    clock.advance(1100);
    const wWrap = session.setRadarParams({ max_moving_gate: 6 }, structuredClone(dA2.device.radarParams.values));
    await waitForActionStart(dA2.device, 1);
    clock.advance(20);
    await session.stop();
    await wWrap;

    clock.advance(1100);
    const dA3 = wiredDevice(clock, 'ld2410b', { identity: { device_id: 'r7r1-dev-a' } });
    dA3.device.bootId = bootA2;
    dA3.device.radarParams.read_ms = 100;
    dA3.device.radarParams.values.max_moving_gate = 6;
    await session.attach(dA3.transport);
    const recWrap = await session.recoverRadarOp();
    assert.equal(recWrap.ok, true);
    assert.equal(recWrap.matched, true);
    assert.equal(session.snapshot().pendingRadarWrite, null);
    await session.stop();
  });
});

test('R7-R2-01 Group A & B: manual readRadarParams validation across LD2410B/LD2410C/LD2412/LD2420, interleaving, and cross-device cache isolation', async (t) => {
  const MODELS = [
    { profile: 'ld2410b', field: 'max_moving_gate', initVal: 8, targetVal: 6 },
    { profile: 'ld2410c', field: 'max_moving_gate', initVal: 8, targetVal: 6 },
    { profile: 'ld2412', field: 'max_gate', initVal: 12, targetVal: 10 },
    { profile: 'ld2420', field: 'max_gate', initVal: 12, targetVal: 10 },
  ];

  for (const m of MODELS) {
    await t.test(`${m.profile}: manual read rejects stale/missing_ms/invalid_ms/failed/omitted/incomplete & preserves baseline`, async () => {
      const clock = createClock(120000);
      const session = createSession(clock);
      const bootId = 'abab1111222233334444555566667777';
      const devId = `r7r2-man-${m.profile}`;

      const w = wiredDevice(clock, m.profile, { identity: { device_id: devId } });
      w.device.bootId = bootId;
      w.device.radarParams.values[m.field] = m.initVal;
      w.device.radarParams.values.move_threshold[0] = 0; // legitimate zero value preserved
      w.device.radarParams.read_ms = 300;
      await session.attach(w.transport);

      let mode = 'normal';
      const realStatus = w.device.status.bind(w.device);
      w.device.status = (now) => {
        const body = structuredClone(realStatus(now));
        if (mode === 'stale') {
          body.radar_params.state = 'ready';
          body.radar_params.read_ms = 299;
          body.radar_params.values[m.field] = m.targetVal;
        } else if (mode === 'null_ms') {
          body.radar_params.state = 'ready';
          body.radar_params.read_ms = null;
          body.radar_params.values[m.field] = m.targetVal;
        } else if (mode === 'neg_ms') {
          body.radar_params.state = 'ready';
          body.radar_params.read_ms = -5;
          body.radar_params.values[m.field] = m.targetVal;
        } else if (mode === 'failed_state') {
          body.radar_params.state = 'failed';
          body.radar_params.values = null;
        } else if (mode === 'omitted') {
          delete body.radar_params;
        } else if (mode === 'missing_field') {
          body.radar_params.state = 'ready';
          body.radar_params.read_ms = now + 500;
          delete body.radar_params.values[m.field];
        } else if (mode === 'short_array') {
          body.radar_params.state = 'ready';
          body.radar_params.read_ms = now + 500;
          body.radar_params.values.move_threshold = [50];
        } else if (mode === 'same_ms') {
          body.radar_params.state = 'ready';
          body.radar_params.read_ms = session.snapshot().status.radar_params.read_ms;
        }
        return body;
      };

      // 1. Normal complete initial read
      const okInit = await session.readRadarParams();
      assert.equal(okInit.ok, true);
      assert.equal(okInit.radarParams.values[m.field], m.initVal);
      assert.equal(okInit.radarParams.values.move_threshold[0], 0);
      assert.equal(session.snapshot().radarOp?.state, 'succeeded');
      const trustedMs = session.snapshot().status.radar_params.read_ms;

      // Update device internal truth while status() overrides inject failure cases
      w.device.radarParams.values[m.field] = m.targetVal;

      // Run cases in two bounded batches (simulator retains up to 8 completed jobs for 5 min)
      const batch1 = [
        ['stale', 'stale_readback_time'],
        ['stale', 'stale_readback_time'], // repeated stale
        ['null_ms', 'missing_readback_time'],
        ['neg_ms', 'invalid_readback_time'],
        ['failed_state', 'invalid_readback_status'],
        ['omitted', 'missing_readback_params'],
      ];
      for (const [mName, expectedReason] of batch1) {
        mode = mName;
        const r = await session.readRadarParams();
        assert.equal(r.ok, false, `${m.profile} ${mName} must reject`);
        assert.equal(r.reason, expectedReason, `${m.profile} ${mName} reason`);
        assert.equal(session.snapshot().radarOp?.state, 'failed');
        assert.equal(session.snapshot().radarOp?.reason, expectedReason);
        // Cached trusted display preserved without masquerading failure as success or downgrading read_ms
        assert.equal(session.snapshot().status?.radar_params?.read_ms, trustedMs);
        assert.equal(session.snapshot().status?.radar_params?.values?.[m.field], m.initVal);
      }

      // 7a. Same-millisecond legitimate read allowed cleanly (job #8)
      mode = 'same_ms';
      clock.advance(1100);
      const rSame = await session.readRadarParams();
      assert.equal(rSame.ok, true);
      assert.equal(rSame.radarParams.values[m.field], m.targetVal);
      await session.stop();

      // Batch 2 on a fresh session (within simulator's 8-job retention window):
      // missing_field, short_array, and follow-up advancing normal read
      clock.advance(1100);
      const w2 = wiredDevice(clock, m.profile, { identity: { device_id: `${devId}-batch2` } });
      w2.device.bootId = bootId;
      w2.device.radarParams.values[m.field] = m.initVal;
      w2.device.radarParams.values.move_threshold[0] = 0;
      w2.device.radarParams.read_ms = 300;
      await session.attach(w2.transport);

      let mode2 = 'normal';
      const realStatus2 = w2.device.status.bind(w2.device);
      w2.device.status = (now) => {
        const body = structuredClone(realStatus2(now));
        if (mode2 === 'missing_field') {
          body.radar_params.state = 'ready';
          body.radar_params.read_ms = now + 500;
          delete body.radar_params.values[m.field];
        } else if (mode2 === 'short_array') {
          body.radar_params.state = 'ready';
          body.radar_params.read_ms = now + 500;
          body.radar_params.values.move_threshold = [50];
        }
        return body;
      };

      const okInit2 = await session.readRadarParams();
      assert.equal(okInit2.ok, true);
      const trustedMs2 = session.snapshot().status.radar_params.read_ms;
      w2.device.radarParams.values[m.field] = m.targetVal;

      for (const [mName, expectedReason] of [
        ['missing_field', 'incomplete_readback_values'],
        ['short_array', 'incomplete_readback_values'],
      ]) {
        mode2 = mName;
        const r = await session.readRadarParams();
        assert.equal(r.ok, false, `${m.profile} ${mName} must reject`);
        assert.equal(r.reason, expectedReason, `${m.profile} ${mName} reason`);
        assert.equal(session.snapshot().radarOp?.state, 'failed');
        assert.equal(session.snapshot().radarOp?.reason, expectedReason);
        assert.equal(session.snapshot().status?.radar_params?.read_ms, trustedMs2);
        assert.equal(session.snapshot().status?.radar_params?.values?.[m.field], m.initVal);
      }

      // 7b. Follow-up advancing read succeeds cleanly with device target value
      mode2 = 'normal';
      clock.advance(1100);
      w2.device.radarParams.values.move_threshold[0] = 0;
      const rOk = await session.readRadarParams();
      assert.equal(rOk.ok, true);
      assert.equal(rOk.radarParams.values[m.field], m.targetVal);
      assert.equal(rOk.radarParams.values.move_threshold[0], 0);
      assert.equal(session.snapshot().radarOp?.state, 'succeeded');
      await session.stop();

      // Fresh device or rebooted boot_id omitting radar_params must NOT inherit cached values from prior device/boot
      clock.advance(1100);
      const wOther = wiredDevice(clock, m.profile, { identity: { device_id: `${devId}-fresh-other` } });
      wOther.device.bootId = 'efef0000111122223333444455556666';
      const origOther = wOther.device.status.bind(wOther.device);
      wOther.device.status = (now) => {
        const b = structuredClone(origOther(now));
        delete b.radar_params;
        return b;
      };
      await session.attach(wOther.transport);
      assert.equal(session.snapshot().status?.radar_params ?? null, null);
      const rOtherFail = await session.readRadarParams();
      assert.equal(rOtherFail.ok, false);
      assert.equal(rOtherFail.reason, 'missing_readback_params');
      assert.equal(session.snapshot().status?.radar_params ?? null, null);
      await session.stop();
    });
  }

  await t.test('Group B & pending-write isolation: STATUS_CHANGED(9104) before stale STATUS_GET(200) rejects manual read without clearing pending write or abandon warning', async () => {
    const clock = createClock(1000);
    const session = createSession(clock);
    const bootId = 'cdcd1111222233334444555566667777';
    const devId = 'r7r2-interleave-manual';

    const d1 = wiredDevice(clock, 'ld2410b', { autoCompleteRadarOps: false, identity: { device_id: devId } });
    d1.device.bootId = bootId;
    d1.device.radarParams.read_ms = 100;
    await session.attach(d1.transport);
    const w = session.setRadarParams({ max_moving_gate: 7 }, structuredClone(d1.device.radarParams.values));
    await waitForActionStart(d1.device, 1);
    clock.advance(20);
    await session.stop();
    await w;

    clock.advance(1100);
    const d2 = wiredDevice(clock, 'ld2410b', { identity: { device_id: devId } });
    d2.device.bootId = bootId;
    d2.device.radarParams.read_ms = 300;
    await session.attach(d2.transport);

    let mode = 'normal';
    const realStatus = d2.device.status.bind(d2.device);
    d2.device.status = (now) => {
      const b = structuredClone(realStatus(now));
      if (mode === 'stale200') {
        b.radar_params.state = 'ready';
        b.radar_params.read_ms = 200;
        b.radar_params.values.move_threshold[3] = 43;
        b.wifi = { ...b.wifi, state: 'connected', ssid: 'R7R2Net', ip: '10.0.0.9' };
      } else if (mode === 'valid9200') {
        b.radar_params.state = 'ready';
        b.radar_params.read_ms = 9200;
        b.radar_params.values.move_threshold[3] = 66;
      }
      return b;
    };

    mode = 'stale200';
    d2.device.autoCompleteRadarOps = false;
    const pWait = pauseWait(session);
    const readP = session.readRadarParams();
    await pWait.ready;
    clock.advance(1100);
    const ev = structuredClone(realStatus(clock.now()));
    ev.radar_params.state = 'ready';
    ev.radar_params.read_ms = 9104;
    ev.radar_params.values.move_threshold[3] = 50;
    d2.device.offerEvent(CODE.STATUS_CHANGED, ev);
    d2.device.releaseEvents(clock.now());
    const rJob = Array.from(d2.device.activeJobs.values())[0];
    d2.device.advanceJob(rJob.job_id, 'succeeded', { stage: 'done', result: { verified: false, verification: 'none' } });
    pWait.resume();

    const rStale = await readP;
    assert.equal(rStale.ok, false);
    assert.equal(rStale.reason, 'stale_readback_time');
    assert.equal(session.snapshot().radarOp?.state, 'failed');
    // Baseline stayed 9104 (never downgraded to 200), non-radar wifi updated, pendingRadarWrite intact!
    assert.equal(session.snapshot().status?.radar_params?.read_ms, 9104);
    assert.equal(session.snapshot().status?.wifi?.ssid, 'R7R2Net');
    assert.ok(session.snapshot().pendingRadarWrite);

    // Valid follow-up read recovers manual read cleanly while preserving pendingRadarWrite
    mode = 'valid9200';
    d2.device.autoCompleteRadarOps = true;
    clock.advance(1100);
    const rValid = await session.readRadarParams();
    assert.equal(rValid.ok, true);
    assert.equal(rValid.radarParams.values.move_threshold[3], 66);
    assert.equal(session.snapshot().status?.radar_params?.read_ms, 9200);
    assert.ok(session.snapshot().pendingRadarWrite);
    await session.stop();
  });
});
