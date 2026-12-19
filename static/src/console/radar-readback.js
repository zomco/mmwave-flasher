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

function isBaselineStale(baseline, readMs, currentBoot) {
  if (!baseline) return false;
  if (
    baseline.trustedBootId != null
    && currentBoot != null
    && baseline.trustedBootId === currentBoot
    && isValidUint32Ms(baseline.trustedReadMs)
    && isUint32Backward(baseline.trustedReadMs, readMs)
  ) {
    return true;
  }
  const beforeSameBoot = baseline.beforeBootId == null || currentBoot == null || baseline.beforeBootId === currentBoot;
  if (beforeSameBoot && isValidUint32Ms(baseline.beforeReadMs) && isUint32Backward(baseline.beforeReadMs, readMs)) {
    return true;
  }
  const prevBoot = baseline.prevBootId ?? null;
  if (
    currentBoot != null
    && prevBoot != null
    && currentBoot === prevBoot
    && isValidUint32Ms(baseline.prevReadMs)
    && isUint32Backward(baseline.prevReadMs, readMs)
  ) {
    return true;
  }
  return false;
}

/**
 * Validates a raw incoming `status.radar_params` snapshot for completeness,
 * readiness, model consistency, and monotonic uint32 read_ms within the active
 * boot session. Used both to gate trusted baseline advancement/display state
 * and by readback verdict evaluation.
 */
export function validateRadarParamsSnapshot(rp, { configuredModel = null, baseline = null } = {}) {
  if (rp == null) {
    return { ok: false, reason: 'missing_readback_params', readMs: null, model: null, values: null, specInfo: null };
  }
  if (typeof rp !== 'object' || Array.isArray(rp) || rp.state !== 'ready') {
    return { ok: false, reason: 'invalid_readback_status', readMs: null, model: null, values: null, specInfo: null };
  }
  const normExpectedModel = normalizedModel(configuredModel);
  const rpModel = normalizedModel(rp.model);
  if (rpModel && normExpectedModel && rpModel !== normExpectedModel) {
    return { ok: false, reason: 'model_mismatch', readMs: null, model: rpModel, values: null, specInfo: null };
  }
  if (rp.read_ms == null) {
    return { ok: false, reason: 'missing_readback_time', readMs: null, model: rpModel, values: null, specInfo: null };
  }
  if (!isValidUint32Ms(rp.read_ms)) {
    return { ok: false, reason: 'invalid_readback_time', readMs: null, model: rpModel, values: null, specInfo: null };
  }
  const currentBoot = baseline?.currentBootId ?? null;
  if (isBaselineStale(baseline, rp.read_ms, currentBoot)) {
    return { ok: false, reason: 'stale_readback_time', readMs: rp.read_ms, model: rpModel, values: null, specInfo: null };
  }
  const values = rp.values;
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    return { ok: false, reason: 'incomplete_readback_values', readMs: rp.read_ms, model: rpModel, values: null, specInfo: null };
  }
  const modelKey = rpModel || normExpectedModel;
  const specInfo = validateModelValuesComplete(values, modelKey);
  if (!specInfo.ok) {
    return { ok: false, reason: specInfo.reason, readMs: rp.read_ms, model: rpModel, values: null, specInfo: null };
  }
  return { ok: true, reason: null, readMs: rp.read_ms, model: modelKey, values, specInfo };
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
  const snap = validateRadarParamsSnapshot(status?.radar_params, { configuredModel, baseline });
  if (!snap.ok) {
    return { verdict: 'INDETERMINATE', reason: snap.reason, values: null, readMs: snap.readMs };
  }
  const expectedCheck = validateExpectedFieldsPresent(snap.values, expected, snap.specInfo);
  if (!expectedCheck.ok) {
    return { verdict: 'INDETERMINATE', reason: expectedCheck.reason, values: null, readMs: snap.readMs };
  }
  if (!radarValuesMatch(expected, snap.values)) {
    return { verdict: 'MISMATCH', reason: 'READBACK_MISMATCH', values: snap.values, readMs: snap.readMs };
  }
  return { verdict: 'MATCH', reason: null, values: snap.values, readMs: snap.readMs };
}
