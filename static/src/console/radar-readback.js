import { RADAR_PARAM_SPECS } from './live-metrics.js';

export const RADAR_SCALAR_KEYS = [
  'min_gate',
  'max_gate',
  'max_moving_gate',
  'max_still_gate',
  'unmanned_duration_s',
  'out_polarity',
];

const UINT32_MAX = 0xffffffff;
const UINT32_HALF = 0x80000000;

export function isValidUint32Ms(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= UINT32_MAX;
}

/**
 * Signed 32-bit wraparound comparison on the same boot session: returns true
 * when newMs moved strictly backward relative to oldMs (excluding natural wrap
 * forward by < 2^31 ms).
 */
export function isUint32Backward(prevMs, nextMs) {
  if (!isValidUint32Ms(prevMs) || !isValidUint32Ms(nextMs)) return true;
  const delta = (nextMs - prevMs) >>> 0;
  return delta >= UINT32_HALF;
}

export function hasExpectedRadarParams(expected) {
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) return false;
  for (const key of RADAR_SCALAR_KEYS) {
    if (expected[key] != null) return true;
  }
  for (const arrKey of ['move_threshold', 'still_threshold']) {
    if (Array.isArray(expected[arrKey]) && expected[arrKey].some((v) => v != null)) return true;
  }
  if (Number.isInteger(expected.gate) && (expected.move != null || expected.still != null)) return true;
  return false;
}

function normalizedModel(value) {
  const m = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return m || null;
}

function validIntInRange(value, min, max) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function validateModelValuesComplete(values, modelKey) {
  const spec = modelKey ? RADAR_PARAM_SPECS[modelKey] || null : null;
  if (!spec) return { ok: true, spec: null };
  const basicMap = new Map(spec.basic.map(([key, min, max]) => [key, [min, max]]));
  for (const [key, min, max] of spec.basic) {
    if (!Object.hasOwn(values, key) || !validIntInRange(values[key], min, max)) {
      return { ok: false, reason: 'incomplete_readback_values' };
    }
  }
  if (basicMap.has('min_gate') && basicMap.has('max_gate') && values.min_gate > values.max_gate) {
    return { ok: false, reason: 'invalid_readback_values' };
  }
  for (const arrKey of ['move_threshold', 'still_threshold']) {
    const arr = values[arrKey];
    if (!Array.isArray(arr) || arr.length !== spec.gates) {
      return { ok: false, reason: 'incomplete_readback_values' };
    }
    for (let i = 0; i < spec.gates; i += 1) {
      if (!validIntInRange(arr[i], 0, spec.thMax)) {
        return { ok: false, reason: 'invalid_readback_values' };
      }
    }
  }
  return { ok: true, spec, basicMap };
}

function validateExpectedFieldsPresent(values, expected, specInfo) {
  const basicMap = specInfo?.basicMap || null;
  const spec = specInfo?.spec || null;
  for (const key of RADAR_SCALAR_KEYS) {
    if (expected[key] == null) continue;
    if (!Object.hasOwn(values, key)) return { ok: false, reason: 'incomplete_readback_values' };
    const bounds = basicMap?.get(key);
    const ok = bounds
      ? validIntInRange(values[key], bounds[0], bounds[1])
      : validIntInRange(values[key], 0, Number.MAX_SAFE_INTEGER);
    if (!ok) return { ok: false, reason: 'invalid_readback_values' };
  }
  for (const arrKey of ['move_threshold', 'still_threshold']) {
    if (!Array.isArray(expected[arrKey])) continue;
    const arr = values[arrKey];
    if (!Array.isArray(arr) || arr.length === 0 || arr.length < expected[arrKey].length) {
      return { ok: false, reason: 'incomplete_readback_values' };
    }
    if (spec && arr.length !== spec.gates) {
      return { ok: false, reason: 'incomplete_readback_values' };
    }
    const maxTh = spec ? spec.thMax : Number.MAX_SAFE_INTEGER;
    for (let i = 0; i < expected[arrKey].length; i += 1) {
      if (expected[arrKey][i] == null) continue;
      if (i >= arr.length || !validIntInRange(arr[i], 0, maxTh)) {
        return { ok: false, reason: 'invalid_readback_values' };
      }
    }
  }
  if (Number.isInteger(expected.gate)) {
    const idx = expected.gate;
    const maxTh = spec ? spec.thMax : Number.MAX_SAFE_INTEGER;
    if (idx < 0 || (spec && idx >= spec.gates)) {
      return { ok: false, reason: 'invalid_expected_params' };
    }
    if (expected.move != null) {
      const mArr = values.move_threshold;
      if (!Array.isArray(mArr) || idx >= mArr.length || !validIntInRange(mArr[idx], 0, maxTh)) {
        return { ok: false, reason: 'incomplete_readback_values' };
      }
    }
    if (expected.still != null) {
      const sArr = values.still_threshold;
      if (!Array.isArray(sArr) || idx >= sArr.length || !validIntInRange(sArr[idx], 0, maxTh)) {
        return { ok: false, reason: 'incomplete_readback_values' };
      }
    }
  }
  return { ok: true };
}

export function radarValuesMatch(expected, actual) {
  if (!hasExpectedRadarParams(expected) || !actual || typeof actual !== 'object') return false;
  for (const key of RADAR_SCALAR_KEYS) {
    if (expected[key] != null && actual[key] !== expected[key]) return false;
  }
  for (const arrKey of ['move_threshold', 'still_threshold']) {
    if (!Array.isArray(expected[arrKey])) continue;
    if (!Array.isArray(actual[arrKey])) return false;
    for (let i = 0; i < expected[arrKey].length; i += 1) {
      if (expected[arrKey][i] != null && actual[arrKey][i] !== expected[arrKey][i]) return false;
    }
  }
  if (Number.isInteger(expected.gate)) {
    if (expected.move != null && actual.move_threshold?.[expected.gate] !== expected.move) return false;
    if (expected.still != null && actual.still_threshold?.[expected.gate] !== expected.still) return false;
  }
  return true;
}

/**
 * Unified readback evaluator shared by live write confirmation and recovery.
 * Distinguishes MATCH, MISMATCH, and INDETERMINATE; only MATCH or a credible
 * complete MISMATCH may clear protection or settle terminal state.
 */
export function validateRadarReadback({
  status,
  expected,
  configuredModel = null,
  baseline = null,
  validReadJob = true,
}) {
  if (!validReadJob) {
    return { verdict: 'INDETERMINATE', reason: 'verify_readback_failed', values: null, readMs: null };
  }
  if (!hasExpectedRadarParams(expected)) {
    return { verdict: 'INDETERMINATE', reason: 'missing_expected_params', values: null, readMs: null };
  }
  const rp = status?.radar_params;
  if (!rp || typeof rp !== 'object' || rp.state !== 'ready') {
    return { verdict: 'INDETERMINATE', reason: 'invalid_readback_status', values: null, readMs: null };
  }
  const normExpectedModel = normalizedModel(configuredModel);
  const rpModel = normalizedModel(rp.model);
  if (rpModel && normExpectedModel && rpModel !== normExpectedModel) {
    return { verdict: 'INDETERMINATE', reason: 'model_mismatch', values: null, readMs: null };
  }
  if (rp.read_ms == null) {
    return { verdict: 'INDETERMINATE', reason: 'missing_readback_time', values: null, readMs: null };
  }
  if (!isValidUint32Ms(rp.read_ms)) {
    return { verdict: 'INDETERMINATE', reason: 'invalid_readback_time', values: null, readMs: null };
  }
  if (baseline) {
    const currentBoot = baseline.currentBootId ?? null;
    const prevBoot = baseline.prevBootId ?? null;
    if (isValidUint32Ms(baseline.beforeReadMs) && isUint32Backward(baseline.beforeReadMs, rp.read_ms)) {
      return { verdict: 'INDETERMINATE', reason: 'stale_readback_time', values: null, readMs: rp.read_ms };
    }
    if (
      currentBoot != null
      && prevBoot != null
      && currentBoot === prevBoot
      && isValidUint32Ms(baseline.prevReadMs)
      && isUint32Backward(baseline.prevReadMs, rp.read_ms)
    ) {
      return { verdict: 'INDETERMINATE', reason: 'stale_readback_time', values: null, readMs: rp.read_ms };
    }
  }
  const values = rp.values;
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    return { verdict: 'INDETERMINATE', reason: 'incomplete_readback_values', values: null, readMs: rp.read_ms };
  }
  const modelKey = rpModel || normExpectedModel;
  const specCheck = validateModelValuesComplete(values, modelKey);
  if (!specCheck.ok) {
    return { verdict: 'INDETERMINATE', reason: specCheck.reason, values: null, readMs: rp.read_ms };
  }
  const expectedCheck = validateExpectedFieldsPresent(values, expected, specCheck);
  if (!expectedCheck.ok) {
    return { verdict: 'INDETERMINATE', reason: expectedCheck.reason, values: null, readMs: rp.read_ms };
  }
  if (!radarValuesMatch(expected, values)) {
    return { verdict: 'MISMATCH', reason: 'READBACK_MISMATCH', values, readMs: rp.read_ms };
  }
  return { verdict: 'MATCH', reason: null, values, readMs: rp.read_ms };
}
