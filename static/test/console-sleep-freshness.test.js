import test from 'node:test';
import assert from 'node:assert/strict';
import { assessObservation } from '../src/console/observe.js';
import { ProtocolClient } from '../src/protocol/client.js';

const MINUTE = 60 * 1000;

function view({ sleepAgeMs, heartAgeMs = 0, sentMs = 10 * MINUTE, waitMs = 0, sessionLive = true, activeBootId = 'a' }) {
  const client = new ProtocolClient({ onData() {} }, { clock: { now: () => 0, kind: 'fake' } });
  const body = {
    presence: { value: true, quality: 'valid', sample_ms: sentMs },
    targets: [],
    targets_quality: 'valid',
    targets_ms: sentMs,
    metrics: {
      'sleep.state': { value: 1, quality: 'valid', sample_ms: sentMs - sleepAgeMs },
      'heart_rate': { value: 70, quality: 'valid', sample_ms: sentMs - heartAgeMs },
      'body.movement': { value: null, quality: 'unknown', sample_ms: null },
    },
  };
  const context = {
    sessionLive,
    protocol: 'online',
    bootId: 'a',
    activeBootId,
    sentMs,
    receivedAt: sentMs,
    staleAfterMs: 8000,
    now: sentMs + waitMs,
  };
  return assessObservation(body, context, (field, ctx) => client.qualityOf(field, ctx));
}

const field = (result, key) => result.vitalFields.find((item) => item.key === key);

test('sleep keeps its own ten-minute window while fast metrics still expire at eight seconds', () => {
  const result = view({ sleepAgeMs: 5 * MINUTE, heartAgeMs: 5 * MINUTE });
  assert.equal(field(result, 'sleep.state').state, 'valid');
  assert.equal(field(result, 'sleep.state').value, 1);
  assert.equal(field(result, 'heart_rate').state, 'stale');
  assert.equal(result.presence, 'present');
});

test('sleep expires after ten minutes even when position data is fresh', () => {
  const result = view({ sleepAgeMs: 11 * MINUTE });
  assert.equal(field(result, 'sleep.state').state, 'stale');
  assert.equal(result.presence, 'present');
});

test('waiting without new frames expires sleep at the same ten-minute mark', () => {
  assert.equal(field(view({ sleepAgeMs: 0, waitMs: 9 * MINUTE }), 'sleep.state').state, 'valid');
  assert.equal(field(view({ sleepAgeMs: 0, waitMs: 11 * MINUTE }), 'sleep.state').state, 'stale');
});

test('a disconnected session and a restarted radar never show live sleep', () => {
  const offline = view({ sleepAgeMs: 0, sessionLive: false });
  assert.equal(offline.historical, true);
  assert.equal(field(offline, 'sleep.state').state, 'stale');
  const restarted = view({ sleepAgeMs: 0, activeBootId: 'b' });
  assert.equal(field(restarted, 'sleep.state').state, 'stale');
});

test('an unknown body movement is not reported as zero', () => {
  const result = view({ sleepAgeMs: 0 });
  assert.equal(field(result, 'body.movement').state, 'unknown');
  assert.equal(field(result, 'body.movement').value, null);
});
