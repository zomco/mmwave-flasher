import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnosticGroups, diagnosticValue } from '../src/console/diagnostics.js';
import { serialPortName } from '../src/console/web-serial-transport.js';
import { stackStatus, presentation } from '../src/console/presentation.js';
import { consoleCopy } from '../src/console/copy.js';
import { metricPresentation } from '../src/console/live-metrics.js';

test('port names are explicit bridge metadata, never guessed from USB IDs', () => {
  assert.equal(serialPortName({ getInfo: () => ({ usbVendorId: 123, usbProductId: 10 }) }), null);
  assert.equal(serialPortName({ getInfo: () => ({ portName: 'COM10' }) }), 'COM10');
  assert.equal(serialPortName({ getInfo() { throw new Error('gone'); } }), null);
});

test('radar module version never borrows controller firmware or opaque identity', () => {
  const snap = { layers: { port: 'open', protocol: 'online', radar: 'healthy' },
    sessionLive: true, status: { uptime_ms: 0 }, serialPortName: 'COM10',
    identity: { firmware_version: 'Alpha.13', radar_identity: 'hardware-A', configured_model: 'ld2450' } };
  const show = () => stackStatus(snap, consoleCopy.zh, presentation.zh, { presence: 'present' });
  assert.equal(show()[0].detail, 'COM10');
  assert.equal(show()[3].extra, '雷达固件 · 未知');
  snap.identity.radar_firmware_version = 'V2.04';
  assert.equal(show()[3].extra, '雷达固件 · V2.04');
  delete snap.serialPortName;
  assert.equal(show()[0].detail, 'USB 串口');
  assert.equal(show()[0].extra, undefined);
});

test('diagnostic categories preserve unknown counters and zero values', () => {
  const groups = diagnosticGroups({ uptime_ms: 0, counters: { rx_frames: 0, radar_frames: 22, future_counter: 4 } }, 'zh');
  assert.equal(groups.find(g => g.id === 'protocol').items[0].value, 0);
  assert.equal(groups.find(g => g.id === 'radar').items.find(i => i.key === 'radar_frames').value, 22);
  assert.equal(groups.find(g => g.id === 'other').items[0].key, 'future_counter');
  assert.equal(diagnosticValue('uptime_ms', 3661000, 'zh'), '1:01:01');
  assert.equal(diagnosticValue('uptime_ms', null, 'zh'), '—');
});

test('live categories retain freshness and distinguish firmware-derived results', () => {
  const show = key => metricPresentation({key, state: 'stale', value: 80}, 'zh', consoleCopy.zh.states);
  assert.equal(show('heart_rate').category, 'advanced');
  assert.equal(show('heart_rate').value, consoleCopy.zh.states.stale);
  assert.equal(show('speed.cm_s').category, 'basic');
  assert.equal(show('motion.state').category, 'basic');
  assert.equal(show('areas.occupancy').group, 'enhanced');
});
