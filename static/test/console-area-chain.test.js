import test from 'node:test';
import assert from 'node:assert/strict';
import { validateEvent } from '../src/protocol/contract.js';
import { assessObservation } from '../src/console/observe.js';
import { ProtocolClient } from '../src/protocol/client.js';
import { visibleMetricFields, metricPresentation } from '../src/console/live-metrics.js';
import { consoleCopy } from '../src/console/copy.js';

const SENT = 60000;
const SAMPLE = SENT - 20;

function metric(value, quality = 'valid') {
  return quality === 'valid' ? { value, quality, sample_ms: SAMPLE } : { value: null, quality, sample_ms: null };
}

function frame({ occupancy, configured, enhanced = 1, occupancyQuality = 'valid', gates = null }) {
  const body = {
    source_seq: 12,
    sent_ms: SENT,
    origin: 'hardware',
    presence: { value: true, quality: 'valid', sample_ms: SAMPLE },
    targets_quality: 'valid',
    targets_ms: SAMPLE,
    targets: [{ id: 't0', range_cm: 120, position_quality: 'valid', position_ms: SAMPLE, boundary: 'not_applicable', speed_cm_s: null }],
    metrics: {
      'distance.cm': metric(120),
      'presence.enhanced': metric(enhanced),
      'areas.occupancy': metric(occupancy, occupancyQuality),
      'areas.configured': metric(configured),
    },
  };
  if (gates) body.gates = gates;
  return body;
}

// The shape the firmware capability catalog emits for a 1D range-configured model.
const capabilities = [
  { kind: 'feature', id: 'presence', supported: true },
  { kind: 'feature', id: 'distance.cm', supported: true },
  { kind: 'feature', id: 'areas.occupancy', supported: true, max_targets: 1 },
];

function render(body, caps = capabilities, model = 'LD2412') {
  assert.equal(validateEvent(0x8001, body), true, 'the page protocol validator must accept the frame');
  const client = new ProtocolClient({ onData() {} }, { clock: { now: () => 0, kind: 'fake' } });
  const context = { sessionLive: true, protocol: 'online', bootId: 'a', activeBootId: 'a', sentMs: SENT, receivedAt: SENT, staleAfterMs: 8000, now: SENT };
  const reading = assessObservation(body, context, (field, ctx) => client.qualityOf(field, ctx));
  const configured = Number.isInteger(body.metrics['areas.configured']?.value) ? body.metrics['areas.configured'].value : null;
  const shown = visibleMetricFields(reading, caps, body.metrics)
    .map((field) => metricPresentation(field, 'zh', consoleCopy.zh.states, model, configured));
  return { reading, shown, text: shown.map((item) => `${item.label}：${item.value}`).join(' | ') };
}

test('near band occupied, far band clear', () => {
  const { text } = render(frame({ occupancy: 1, configured: 3 }));
  assert.match(text, /近区域 · 有人/);
  assert.match(text, /远区域 · 无人/);
});

test('far band occupied', () => {
  const { text } = render(frame({ occupancy: 2, configured: 3 }));
  assert.match(text, /近区域 · 无人/);
  assert.match(text, /远区域 · 有人/);
});

test('nobody in both bands', () => {
  const { text } = render(frame({ occupancy: 0, configured: 3 }));
  assert.match(text, /近区域 · 无人/);
  assert.match(text, /远区域 · 无人/);
});

test('an unconfigured band is not shown as empty', () => {
  const { text } = render(frame({ occupancy: 1, configured: 1 }));
  assert.match(text, /近区域 · 有人/);
  assert.doesNotMatch(text, /远区域/);
  assert.doesNotMatch(text, /areas.configured/);
});

test('a denied capability hides the area result', () => {
  const { shown } = render(frame({ occupancy: 1, configured: 3 }), [{ id: 'areas.occupancy', supported: false }]);
  assert.equal(shown.some((item) => item.key === 'areas.occupancy'), false);
});

test('unknown area data is not shown as nobody', () => {
  const { text } = render(frame({ occupancy: 0, configured: 3, occupancyQuality: 'unknown' }));
  assert.doesNotMatch(text, /无人/);
  assert.match(text, new RegExp(consoleCopy.zh.states.unknown));
});

test('raw presence and enhanced presence can differ', () => {
  const { reading, text } = render(frame({ occupancy: 0, configured: 3, enhanced: 0 }));
  assert.equal(reading.presence, 'present');
  assert.match(text, /增强存在：无人/);
  const shown = render(frame({ occupancy: 1, configured: 3, enhanced: 1 }));
  assert.match(shown.text, /增强存在：有人/);
});

test('a full gate frame passes the same production chain', () => {
  const gates = {
    move: Array.from({ length: 14 }, (_, i) => i * 7),
    still: Array.from({ length: 14 }, (_, i) => 100 - i * 5),
    move_threshold: Array.from({ length: 14 }, () => 50),
    still_threshold: Array.from({ length: 14 }, () => 40),
  };
  const body = frame({ occupancy: 1, configured: 3, gates });
  assert.equal(validateEvent(0x8001, body), true);
  assert.deepEqual(body.gates.move.length, 14);
  const { text } = render(body);
  assert.match(text, /近区域 · 有人/);
});
