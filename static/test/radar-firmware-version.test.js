import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { ProtocolClient } from '../src/protocol/client.js';
import { createClock } from '../src/protocol/clock.js';
import { CODE } from '../src/protocol/limits.js';
import { observation, SimulatedDevice } from '../src/protocol/simulator.js';
import { ConsoleSession } from '../src/console/session.js';
import { consoleCopy } from '../src/console/copy.js';
import { presentation, stackStatus } from '../src/console/presentation.js';

function makeHarness(deviceOptions = {}) {
  const clock = createClock(5000);
  let device = new SimulatedDevice({ profile: 'range1d', clock, ...deviceOptions });
  const advance = clock.advance.bind(clock);
  clock.advance = (ms) => {
    advance(ms);
    device.poll(clock.now());
  };
  const session = new ConsoleSession({ clock, helloTimeout: 8000, rpcTimeout: 1000 });
  const transport = {
    write(bytes) { device.ingest(bytes); },
    onData() {},
    close() { device.disconnect(); },
    start() {},
  };
  session.clientFactory = (next, extras) => {
    const client = new ProtocolClient(next, extras);
    device.onWire((bytes) => client.ingest(bytes));
    return client;
  };
  return {
    clock,
    get device() { return device; },
    swap(next) { device = next; },
    transport,
    session,
  };
}

test('DEVICE_INFO with radar_firmware_version displays distinct from host version and works when null or omitted', async () => {
  const populated = makeHarness({ radarFirmwareVersion: 'V1.10.24041810' });
  assert.equal((await populated.session.attach(populated.transport, { mode: 'simulation' })).ok, true);
  populated.device.emitTelemetry(observation('1d'));
  const snap = populated.session.snapshot();
  const layersZh = stackStatus(snap, consoleCopy.zh, presentation.zh, populated.session.observationView());
  assert.equal(layersZh[2].id, 'controller');
  assert.match(layersZh[2].detail, /simulation/);
  assert.equal(layersZh[3].id, 'radar');
  assert.equal(layersZh[3].extra, '雷达固件 · V1.10.24041810');
  assert.equal(layersZh[3].good, true);
  const layersEn = stackStatus(snap, consoleCopy.en, presentation.en, populated.session.observationView());
  assert.equal(layersEn[3].extra, 'Radar firmware · V1.10.24041810');
  await populated.session.stop();

  const missingField = makeHarness({ radarFirmwareVersion: undefined });
  assert.equal((await missingField.session.attach(missingField.transport, { mode: 'simulation' })).ok, true);
  missingField.device.emitTelemetry(observation('1d'));
  const oldLayers = stackStatus(missingField.session.snapshot(), consoleCopy.zh, presentation.zh, missingField.session.observationView());
  assert.equal(oldLayers[3].extra, '雷达固件 · 未知');
  assert.equal(oldLayers[3].good, true);
  // Old firmware omitting field must NOT schedule redundant DEVICE_INFO polling
  missingField.clock.advance(10000);
  missingField.session.touchClock();
  assert.equal(missingField.session.fwRefreshAttempts, 0);
  await missingField.session.stop();
});

test('delayed STATUS_CHANGED auto-updates unknown radar firmware without reconnect', async () => {
  const box = makeHarness({ radarFirmwareVersion: null });
  assert.equal((await box.session.attach(box.transport, { mode: 'simulation' })).ok, true);
  box.device.emitTelemetry(observation('1d'));
  let layers = stackStatus(box.session.snapshot(), consoleCopy.zh, presentation.zh, box.session.observationView());
  assert.equal(layers[3].extra, '雷达固件 · 未知');
  assert.equal(layers[3].good, true);

  box.device.setRadarFirmwareVersion('V1.10.24041810');
  assert.equal(box.session.identity.radar_firmware_version, 'V1.10.24041810');
  layers = stackStatus(box.session.snapshot(), consoleCopy.zh, presentation.zh, box.session.observationView());
  assert.equal(layers[3].extra, '雷达固件 · V1.10.24041810');
  assert.equal(box.session.diagnosticExport().identity.radar_firmware_version, 'V1.10.24041810');
  await box.session.stop();
});

test('bounded touchClock refresh resolves late DEVICE_INFO and stops after 3 attempts if permanently unknown', async () => {
  const box = makeHarness({ radarFirmwareVersion: null });
  assert.equal((await box.session.attach(box.transport, { mode: 'simulation' })).ok, true);
  assert.equal(box.session.identity.radar_firmware_version, null);

  box.device.setRadarFirmwareVersion('G60SM1SYv010107', { notify: false });
  box.clock.advance(2500);
  box.session.touchClock();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(box.session.identity.radar_firmware_version, 'G60SM1SYv010107');
  assert.equal(box.session.fwRefreshAttempts, 1);
  await box.session.stop();

  const permanentNull = makeHarness({ radarFirmwareVersion: null });
  assert.equal((await permanentNull.session.attach(permanentNull.transport, { mode: 'simulation' })).ok, true);
  for (const delta of [2500, 3000, 4000, 5000, 5000]) {
    permanentNull.clock.advance(delta);
    permanentNull.session.touchClock();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(permanentNull.session.fwRefreshAttempts, 3);
  assert.equal(permanentNull.session.identity.radar_firmware_version, null);
  await permanentNull.session.stop();
});

test('disconnect, device switch, and late mismatched boot_id never leak previous radar firmware', async () => {
  const box = makeHarness({ radarFirmwareVersion: 'V1.10.24041810' });
  const second = new SimulatedDevice({ profile: 'r60', clock: box.clock, radarFirmwareVersion: null });
  second.bootId = '11111111111111111111111111111111';

  assert.equal((await box.session.attach(box.transport, { mode: 'hardware' })).ok, true);
  assert.equal(box.session.identity.radar_firmware_version, 'V1.10.24041810');
  const firstBootId = box.session.bootId;

  await box.session.stop();
  const afterDisconnect = stackStatus(box.session.snapshot(), consoleCopy.zh, presentation.zh, box.session.observationView());
  assert.equal(afterDisconnect[3].extra, '雷达固件 · 未知');

  box.swap(second);
  assert.equal((await box.session.attach(box.transport, { mode: 'hardware' })).ok, true);
  assert.equal(box.session.identity.radar_firmware_version, null);

  // Late mismatched DEVICE_INFO / wrong boot_id must be ignored
  box.session.mergeDeviceInfo({
    device_id: box.session.identity.device_id,
    boot_id: firstBootId,
    radar_firmware_version: 'V9.99.LEAKED',
  });
  assert.equal(box.session.identity.radar_firmware_version, null);

  // Simulated stale session frame ignored
  box.session.takeEvent({ code: CODE.STATUS_CHANGED, sessionId: 999999, json: { radar_firmware_version: 'V8.88.LEAKED' } });
  assert.equal(box.session.identity.radar_firmware_version, null);
  await box.session.stop();
});

test('DeviceStack renders radar firmware as plain text and strips control characters safely', async (t) => {
  const server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    server: { middlewareMode: true },
    optimizeDeps: { noDiscovery: true },
    logLevel: 'error',
  });
  t.after(() => server.close());
  const { default: DeviceStack } = await server.ssrLoadModule('/src/console/DeviceStack.jsx');

  const box = makeHarness({ radarFirmwareVersion: '  <img src=x onerror=alert(1)>\r\n\x07  ' });
  assert.equal((await box.session.attach(box.transport, { mode: 'simulation' })).ok, true);
  box.device.emitTelemetry(observation('1d'));
  assert.equal(box.session.identity.radar_firmware_version, '<img src=x onerror=alert(1)>');
  const html = renderToStaticMarkup(React.createElement(DeviceStack, {
    snap: box.session.snapshot(),
    t: consoleCopy.zh,
    u: presentation.zh,
    view: box.session.observationView(),
  }));
  assert.equal(html.includes('<img'), false);
  assert.equal(html.includes('&lt;img src=x onerror=alert(1)&gt;'), true);
  await box.session.stop();
});
