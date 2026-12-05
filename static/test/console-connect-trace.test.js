import test from 'node:test';
import assert from 'node:assert/strict';
import { ProtocolClient } from '../src/protocol/client.js';
import { createClock } from '../src/protocol/clock.js';
import { CODE } from '../src/protocol/limits.js';
import { SimulatedDevice, observation } from '../src/protocol/simulator.js';
import { ConsoleSession } from '../src/console/session.js';
import { SAVE } from '../src/console/pending-save.js';

function harness(profile) {
  const clock = createClock(5000);
  let device = new SimulatedDevice({ profile: profile || 'r60', clock });
  const session = new ConsoleSession({ clock, helloTimeout: 8000, rpcTimeout: 1000 });
  const advance = clock.advance.bind(clock);
  clock.advance = (ms) => {
    advance(ms);
    device.poll(clock.now());
  };
  const transport = {
    write(bytes) { device.ingest(bytes); },
    onData() {},
    close() { device.expire(); },
    start() {},
  };
  session.clientFactory = (next, extras) => {
    const client = new ProtocolClient(next, extras);
    device.onWire((bytes) => client.ingest(bytes));
    return client;
  };
  return {
    clock,
    session,
    transport,
    get device() { return device; },
    swap(next) {
      device = next;
      session.clientFactory = (transportNext, extras) => {
        const client = new ProtocolClient(transportNext, extras);
        device.onWire((bytes) => client.ingest(bytes));
        return client;
      };
    },
  };
}

function latest(session) {
  const attempts = session.diagnosticExport().connection.attempts;
  return attempts[attempts.length - 1];
}

async function micro() {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
}

async function silentHello(session, clock, transport) {
  const pending = session.attach(transport, { mode: 'hardware' });
  await micro();
  clock.advance(session.helloTimeout * 2);
  return pending;
}

test('no HELLO response records handshake timeout without inventing identity', async () => {
  const clock = createClock(0);
  const session = new ConsoleSession({ clock, helloTimeout: 40, rpcTimeout: 40 });
  const transport = { write() {}, start() {}, close() {}, onData() {} };
  const result = await silentHello(session, clock, transport);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'timeout');
  const dumped = session.diagnosticExport();
  const attempt = dumped.connection.attempts[0];
  assert.equal(dumped.diagnostic_format, 'connection-summary-1');
  assert.equal(dumped.build.status, 'unknown');
  assert.equal(dumped.build.commit, null);
  assert.equal(Object.hasOwn(dumped, 'diagnostic_build'), false);
  assert.equal(Object.hasOwn(dumped, 'base_commit'), false);
  assert.equal(dumped.identity, null);
  assert.equal(dumped.observation_count, 0);
  assert.equal(attempt.failure.step, 'hello');
  assert.equal(attempt.failure.code, 'timeout');
  assert.equal(attempt.outcome, 'init_failed');
  assert.equal(attempt.identity, null);
  assert.equal(attempt.responses, 0);
  assert.equal(attempt.observations, 0);
  assert.equal(attempt.lastInit, null);
  assert.equal(attempt.heartbeat.okCount, 0);
});

test('HELLO success then a later RPC failure keeps identity and names that step', async () => {
  const box = harness();
  const original = box.device.dispatch.bind(box.device);
  box.device.dispatch = (frame, now) => {
    if (frame.code === CODE.CONFIG_READ) {
      box.device.reply(frame, { ok: false, error: { code: 'BUSY', message: 'config blocked' } });
      return null;
    }
    return original(frame, now);
  };
  const result = await box.session.attach(box.transport, { mode: 'hardware' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'config_read_failed');
  const attempt = latest(box.session);
  assert.equal(attempt.failure.step, 'config');
  assert.equal(attempt.failure.code, 'BUSY');
  assert.notEqual(attempt.failure.step, 'hello');
  assert.notEqual(attempt.lastInit, 'config');
  assert.ok(attempt.steps.some((step) => step.name === 'capabilities' && step.state === 'ok'));
  assert.equal(attempt.outcome, 'init_failed');
  assert.equal(attempt.identity.configured_model, 'r60abd1');
  assert.ok(attempt.responses >= 1);
  assert.equal(attempt.observations, 0);
  assert.equal(box.session.diagnosticExport().identity.configured_model, 'r60abd1');
  await box.session.stop();
});

test('heartbeat expiry after online is not an initialization failure', async () => {
  const box = harness();
  assert.equal((await box.session.attach(box.transport, { mode: 'hardware' })).ok, true);
  box.session.client.stopHeartbeat();
  const left = box.session.client.sessionDeadline - box.clock.now() + 1;
  box.clock.advance(left);
  box.session.touchClock();
  assert.equal(box.session.layers.protocol, 'session_expired');
  const attempt = latest(box.session);
  assert.equal(attempt.outcome, 'session_expired');
  assert.equal(attempt.failure.step, 'session');
  assert.equal(attempt.failure.scope, 'lease');
  assert.equal(attempt.failure.code, 'session_expired');
  assert.equal(attempt.heartbeat.okCount, 0);
  assert.notEqual(attempt.lastInit, 'heartbeat');
  assert.equal(attempt.current, true);
  assert.notEqual(attempt.outcome, 'init_failed');
  await box.session.stop();
  const closed = latest(box.session);
  assert.equal(closed.outcome, 'session_expired');
  assert.equal(closed.historical, true);
  assert.equal(box.session.diagnosticExport().identity, null);
});

test('valid absence stays online and is distinct from receiving no observation', async () => {
  const box = harness();
  assert.equal((await box.session.attach(box.transport, { mode: 'hardware' })).ok, true);
  const before = latest(box.session).observations;
  box.device.enqueue(CODE.TELEMETRY, observation('empty'));
  const view = box.session.presenceView();
  assert.equal(view.state, 'absent');
  assert.equal(view.historical, false);
  const attempt = latest(box.session);
  assert.equal(attempt.outcome, 'online');
  assert.equal(attempt.failure, null);
  assert.ok(attempt.observations > before);
  assert.equal(box.session.layers.protocol, 'online');
  await box.session.stop();
});

test('disconnect keeps the failed summary, and a new device does not inherit it', async () => {
  const box = harness();
  assert.equal((await box.session.attach(box.transport, { mode: 'hardware' })).ok, true);
  const firstModel = box.session.identity.configured_model;
  box.device.faults.delayMs = 60000;
  const late = box.session.refreshHardware().catch((error) => error.message);
  await Promise.resolve();
  await box.session.stop();
  const closed = box.session.diagnosticExport();
  assert.equal(closed.identity, null);
  assert.equal(closed.connection.attempts[0].historical, true);
  assert.equal(closed.connection.attempts[0].identity.configured_model, firstModel);
  const other = new SimulatedDevice({ profile: 'r60', clock: box.clock });
  const hello = other.helloResult.bind(other);
  other.helloResult = (nonce) => {
    const result = hello(nonce);
    result.identity = Object.assign({}, result.identity, { configured_model: 'other-model', dimension: '2D' });
    return result;
  };
  box.swap(other);
  box.device.faults.delayMs = 0;
  const again = await box.session.attach(box.transport, { mode: 'hardware' });
  assert.equal(again.ok, true);
  const fresh = latest(box.session);
  const freshResponses = fresh.responses;
  box.session.client.stopHeartbeat();
  box.clock.advance(60000);
  await late;
  const dumped = box.session.diagnosticExport();
  assert.equal(dumped.connection.attempts[1].responses, freshResponses);
  assert.equal(dumped.identity.configured_model, 'other-model');
  assert.equal(dumped.identity.dimension, '2D');
  assert.equal(dumped.connection.attempts[0].identity.configured_model, firstModel);
  assert.equal(dumped.connection.attempts[0].historical, true);
  assert.equal(dumped.connection.attempts[1].current, true);
  assert.equal(dumped.connection.attempts[1].identity.configured_model, 'other-model');
  assert.equal(box.session.identity.configured_model, 'other-model');
  await box.session.stop();
});

test('diagnostic export redacts secrets and keeps a bounded attempt history', async () => {
  const box = harness();
  assert.equal((await box.session.attach(box.transport, { mode: 'hardware' })).ok, true);
  const secret = 'c48-secret-phrase';
  box.device.enqueue(CODE.LOG, {
    sample_ms: 10,
    level: 'info',
    source: 'wifi',
    message: 'password=' + secret + ' token=' + secret,
    dropped_before: 0,
  });
  const dumped = JSON.stringify(box.session.diagnosticExport());
  assert.equal(dumped.includes(secret), false);
  assert.match(dumped, /redacted/);
  await box.session.stop();

  const clock = createClock(0);
  const session = new ConsoleSession({ clock, helloTimeout: 20, rpcTimeout: 20 });
  const transport = { write() {}, start() {}, close() {}, onData() {} };
  for (let i = 0; i < 9; i += 1) {
    const result = await silentHello(session, clock, transport);
    assert.equal(result.reason, 'timeout');
  }
  const attempts = session.diagnosticExport().connection.attempts;
  assert.equal(attempts.length, 8);
  assert.equal(attempts[0].id, 2);
  assert.equal(attempts[7].id, 9);
  assert.equal(JSON.stringify(attempts).includes(secret), false);
});

test('starting the heartbeat timer is not a successful PING', async () => {
  const box = harness();
  assert.equal((await box.session.attach(box.transport, { mode: 'hardware' })).ok, true);
  const attempt = latest(box.session);
  assert.equal(attempt.outcome, 'online');
  assert.equal(attempt.heartbeat.state, 'scheduled');
  assert.equal(attempt.heartbeat.okCount, 0);
  assert.equal(attempt.heartbeat.lastOkMs, null);
  assert.ok(attempt.steps.some((step) => step.name === 'heartbeat' && step.state === 'scheduled'));
  assert.equal(attempt.steps.some((step) => step.name === 'heartbeat' && step.state === 'ok'), false);
  await box.session.stop();
});

test('successful PING responses update the heartbeat summary and survive later silence', async () => {
  const box = harness();
  assert.equal((await box.session.attach(box.transport, { mode: 'hardware' })).ok, true);
  assert.equal((await box.session.client.ping()).json.ok, true);
  const first = latest(box.session);
  assert.equal(first.heartbeat.okCount, 1);
  box.clock.advance(250);
  assert.equal((await box.session.client.ping()).json.ok, true);
  const second = latest(box.session);
  assert.equal(second.heartbeat.okCount, 2);
  assert.equal(second.heartbeat.state, 'ok');
  assert.ok(second.lastResponseMs > first.lastResponseMs);
  assert.equal(second.heartbeat.lastOkMs, second.lastResponseMs);
  const stamp = second.lastResponseMs;
  box.session.client.stopHeartbeat();
  box.clock.advance(box.session.client.sessionDeadline - box.clock.now() + 1);
  box.session.touchClock();
  const expired = latest(box.session);
  assert.equal(expired.outcome, 'session_expired');
  assert.equal(expired.failure.scope, 'lease');
  assert.equal(expired.heartbeat.okCount, 2);
  assert.equal(expired.heartbeat.lastOkMs, stamp);
  assert.equal(expired.lastResponseMs, stamp);
  await box.session.stop();
});

test('a failed transport write is not counted as a received response', async () => {
  const box = harness();
  const write = box.transport.write.bind(box.transport);
  let writes = 0;
  box.transport.write = (bytes) => {
    writes += 1;
    if (writes > 1) throw new Error('write_failed');
    write(bytes);
  };
  const result = await box.session.attach(box.transport, { mode: 'hardware' });
  assert.equal(result.ok, false);
  const attempt = latest(box.session);
  assert.equal(attempt.failure.step, 'capabilities');
  assert.equal(attempt.failure.code, 'write_failed');
  assert.equal(attempt.responses, 1);
  await box.session.stop();
});

test('STATUS_GET rejection is recorded and does not block the session', async () => {
  const box = harness();
  const original = box.device.dispatch.bind(box.device);
  box.device.dispatch = (frame, now) => {
    if (frame.code === CODE.STATUS_GET) {
      box.device.reply(frame, { ok: false, error: { code: 'UNSUPPORTED', message: 'no status' } });
      return null;
    }
    return original(frame, now);
  };
  const result = await box.session.attach(box.transport, { mode: 'hardware' });
  assert.equal(result.ok, true);
  const attempt = latest(box.session);
  const status = attempt.steps.find((step) => step.name === 'status');
  assert.equal(status.state, 'failed');
  assert.equal(status.code, 'UNSUPPORTED');
  assert.equal(attempt.outcome, 'online');
  assert.ok(attempt.responses >= 1);
  await box.session.stop();
});

test('a skipped config read does not invent a response or a success', async () => {
  const box = harness();
  box.session.save = Object.assign({}, box.session.save, { phase: SAVE.unknown });
  let configReads = 0;
  const original = box.device.dispatch.bind(box.device);
  box.device.dispatch = (frame, now) => {
    if (frame.code === CODE.CONFIG_READ) configReads += 1;
    return original(frame, now);
  };
  const before = box.session.diagnosticExport().connection.attempts.length;
  const result = await box.session.attach(box.transport, { mode: 'hardware' });
  assert.equal(result.ok, true);
  const attempt = latest(box.session);
  const config = attempt.steps.find((step) => step.name === 'config');
  assert.equal(config.state, 'skipped');
  assert.equal(config.code, 'pending_save');
  assert.equal(configReads, 0);
  assert.equal(attempt.outcome, 'online');
  assert.ok(attempt.steps.length >= before);
  await box.session.stop();
});

test('a published build-info commit replaces the unknown local identity', async () => {
  const session = new ConsoleSession({ clock: createClock(0) });
  session.wifi = { ssid: 'lab', password: 'do-not-export' };
  const local = session.diagnosticExport();
  assert.equal(local.build.status, 'unknown');
  assert.equal(JSON.stringify(local).includes('do-not-export'), false);
  session.setPublishedBuild({ commit: 'not-a-commit', repository: 'zomco/mmwave-flasher' });
  assert.equal(session.diagnosticExport().build.status, 'unknown');
  session.setPublishedBuild({
    commit: '61fde2ade31187b0578b51b388983f0103834c86',
    repository: 'zomco/mmwave-flasher',
    componentPin: '7a8b690fa2c70d74ef91620ee81c6e1da955ef1b',
  });
  const published = session.diagnosticExport();
  assert.equal(published.build.status, 'published');
  assert.equal(published.build.commit, '61fde2ade31187b0578b51b388983f0103834c86');
  assert.equal(published.build.component_pin, '7a8b690fa2c70d74ef91620ee81c6e1da955ef1b');
  assert.equal(Object.hasOwn(published, 'diagnostic_build'), false);
});

test('repeated heartbeats stay bounded', async () => {
  const box = harness();
  assert.equal((await box.session.attach(box.transport, { mode: 'hardware' })).ok, true);
  const before = latest(box.session).steps.length;
  for (let i = 0; i < 8; i += 1) {
    box.clock.advance(5000);
    await micro();
  }
  const attempt = latest(box.session);
  assert.equal(attempt.steps.length, before);
  assert.ok(attempt.heartbeat.okCount >= 2);
  assert.equal(attempt.steps.filter((step) => step.name === 'heartbeat').length, 1);
  await box.session.stop();
});
