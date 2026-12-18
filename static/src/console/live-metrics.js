// Names and units describe wire values; freshness is supplied by observationView.
const definitions = {
  'distance.cm': ['目标距离', 'Target distance', 'cm', '目标与雷达之间的距离', 'Distance between target and radar'],
  breath_rate: ['呼吸频率', 'Breathing rate', '次/分', '雷达估计的每分钟呼吸次数，非医疗测量', 'Estimated breaths per minute; not a medical measurement'],
  heart_rate: ['心率', 'Heart rate', '次/分', '雷达估计的每分钟心跳次数，非医疗测量', 'Estimated heartbeats per minute; not a medical measurement'],
  'diagnostics.local_z': ['雷达坐标高度', 'Radar-local height', 'cm', '目标在雷达自身坐标中的 Z 值，不是离地高度', 'Target Z in radar coordinates, not height above the floor'],
  'speed.cm_s': ['移动速度', 'Movement speed', 'cm/s', '雷达上报的目标移动速度', 'Target speed reported by the radar'],
  'motion.state': ['活动状态', 'Activity state', '', '雷达判断的静止或活动状态', 'Still or active state reported by the radar'],
  'body.movement': ['体动幅度', 'Body movement', '', '雷达上报的体动指数（0–100）', 'Radar-reported movement index (0–100)'],
  'sleep.state': ['睡眠状态', 'Sleep state', '', '雷达估计的睡眠状态，非医疗判断', 'Radar-estimated sleep state; not a medical assessment'],
  'areas.occupancy': ['区域占用', 'Area occupancy', '', '固件根据配置的区域判断是否有人', 'Presence within areas configured in firmware'],
  'presence.enhanced': ['增强存在', 'Enhanced presence', '', '固件按距离过滤和区域算出的存在结果，可能与原始存在不同', 'Firmware presence after range filtering and areas; it can differ from raw presence'],
  'motion.moving_energy': ['运动目标能量', 'Moving target energy', '', '雷达上报的运动目标回波能量，不是距离', 'Radar-reported moving target return energy, not distance'],
  'motion.still_energy': ['静止目标能量', 'Stationary target energy', '', '雷达上报的静止目标回波能量，不是距离', 'Radar-reported stationary target return energy, not distance'],
};

export function metricPresentation(field, language, states, model = '', configured = null) {
  const zh = language === 'zh', d = definitions[field.key];
  const label = d ? d[zh ? 0 : 1] : (zh ? '其他测量' : 'Additional measurement') + ' · ' + field.key;
  const help = d ? d[zh ? 3 : 4] : (zh ? '设备扩展字段，含义由固件定义' : 'Device extension; meaning defined by firmware');
  let value = states[field.state] || field.state;
  if (field.state === 'valid') {
    value = field.value == null ? (states.unknown || '—') : typeof field.value === 'object' ? JSON.stringify(field.value) : String(field.value);
    if (field.key === 'areas.occupancy') {
      const occupied = v => v === true ? (zh ? '有人' : 'Occupied') : v === false ? (zh ? '无人' : 'Clear') : (states.unknown || '—');
      if (typeof field.value === 'boolean') value = occupied(field.value);
      else if (Number.isInteger(field.value) && field.value >= 0 && field.value <= 7 && field.key === 'areas.occupancy') {
        const oneD = /^(LD241|LD2420|RD03E)/i.test(String(model));
        const mask = Number.isInteger(configured) ? configured : null;
        const labels = oneD ? (zh ? ['近区域', '远区域'] : ['Near', 'Far']) : [1, 2, 3].map((n) => (zh ? '区域 ' : 'Area ') + n);
        const parts = [];
        labels.forEach((label, i) => {
          const on = Boolean(field.value & (1 << i));
          if (mask == null) {
            parts.push(label + ' · ' + (on ? occupied(true) : (states.unknown || '—')));
          } else if (mask & (1 << i)) {
            parts.push(label + ' · ' + occupied(on));
          }
        });
        value = parts.length ? parts.join(' / ') : (zh ? '未配置区域' : 'No areas configured');
      }
      else if (Array.isArray(field.value) && field.value.every(v => typeof v === 'boolean' || v === null)) {
        value = field.value.length ? field.value.map((v, i) => (zh ? '区域 ' : 'Area ') + (i + 1) + ' · ' + occupied(v)).join(' / ') : (zh ? '无区域结果' : 'No area results');
      }
    }
    if (field.key === 'presence.enhanced' && Number.isInteger(field.value)) {
      value = field.value === 1 ? (zh ? '有人' : 'Present') : (zh ? '无人' : 'Nobody');
    }
    // Numeric enum meanings are model-specific, never extrapolate to other radar models.
    if (String(model).toUpperCase() === 'R60ABD1') {
      const enums = {
        'motion.state': zh ? ['无活动', '静止', '活跃'] : ['No activity', 'Still', 'Active'],
        'sleep.state': zh ? ['深睡', '浅睡', '清醒', '无睡眠状态'] : ['Deep sleep', 'Light sleep', 'Awake', 'No sleep state'],
      };
      if (enums[field.key] && Number.isInteger(field.value)) value = enums[field.key][field.value] ?? value;
    }
    if (d?.[2] && typeof field.value === 'number') value += ' ' + (zh ? d[2] : d[2] === '次/分' ? (field.key === 'heart_rate' ? 'bpm' : 'breaths/min') : d[2]);
  }
  const category = ['distance.cm', 'motion.state', 'diagnostics.local_z', 'speed.cm_s'].includes(field.key) ? 'basic' : 'advanced';
  const group = field.key.startsWith('areas.') || field.key === 'presence.enhanced' ? 'enhanced' : d ? 'native' : 'extension';
  return { key: field.key, label, help, value, category, group };
}

/** Capability denials and raw unsupported quality also apply to history. */
export function visibleMetricFields(reading, capabilities = [], rawMetrics = {}) {
  const fields = new Map((reading.vitalFields || []).map(field => [field.key, field]));
  for (const cap of capabilities) {
    if (cap.supported === true && definitions[cap.id] && !fields.has(cap.id)) {
      fields.set(cap.id, { key: cap.id, state: 'unknown', value: null });
    }
  }
  return [...fields.values()].filter(field =>
    field.key !== 'areas.configured'
    &&
    !capabilities.some(cap => cap.id === field.key && cap.supported === false)
    && field.state !== 'unsupported' && rawMetrics?.[field.key]?.quality !== 'unsupported');
}

export function signalLevel(rssi) {
  return !Number.isFinite(rssi) ? 0 : rssi >= -55 ? 3 : rssi >= -70 ? 2 : 1;
}

const SINGLE_ENERGY_MODELS = new Set(['LD2420']);

/**
 * Pure presentation model for per-gate energies and confirmed thresholds.
 * Keeps 0 as 0, keeps missing values as null (never 0), uses a fixed scale per
 * model instead of per-frame peaks, and stops showing stale energy bars while
 * preserving confirmed configuration thresholds distinctly.
 */
export function gateSeriesView(gates, model = '', radarLink = 'healthy', readingOrLive = true) {
  if (!gates || typeof gates !== 'object') return null;
  const norm = String(model || '').toUpperCase();
  const singleEnergy = SINGLE_ENERGY_MODELS.has(norm);
  const scale = singleEnergy ? 65535 : 100;
  const moveArr = Array.isArray(gates.move) ? gates.move : null;
  const stillArr = !singleEnergy && Array.isArray(gates.still) ? gates.still : null;
  const moveThArr = Array.isArray(gates.move_threshold) ? gates.move_threshold : null;
  const stillThArr = Array.isArray(gates.still_threshold) ? gates.still_threshold : null;
  const count = Math.max(moveArr?.length || 0, stillArr?.length || 0, moveThArr?.length || 0, stillThArr?.length || 0);
  const readingLive = typeof readingOrLive === 'boolean'
    ? readingOrLive
    : Boolean(readingOrLive && readingOrLive.live === true && readingOrLive.historical !== true);
  const readingGateState = typeof readingOrLive === 'object' && readingOrLive ? readingOrLive.gates : null;
  const hasEnergies = Boolean((moveArr && moveArr.length) || (stillArr && stillArr.length));
  const missingSampleMs = hasEnergies && (gates.sample_ms == null || !Number.isFinite(gates.sample_ms));
  const stale = readingLive !== true || radarLink === 'stale' || radarLink === 'offline' || readingGateState === 'stale';
  const energyStatus = stale ? (hasEnergies || gates.engineering_mode ? 'stale' : 'missing')
    : gates.engineering_mode === false && !hasEnergies ? 'disabled'
      : hasEnergies && (missingSampleMs || readingGateState === 'unknown') ? 'unknown'
        : hasEnergies ? 'live'
          : 'missing';
  const thresholdStatus = (moveThArr && moveThArr.length) || (stillThArr && stillThArr.length) ? 'confirmed' : 'missing';
  if (!count && energyStatus === 'missing' && thresholdStatus === 'missing') return null;
  const rows = Array.from({ length: count }, (_, i) => ({
    gate: i,
    move: energyStatus === 'live' && Number.isFinite(moveArr?.[i]) ? moveArr[i] : null,
    still: !singleEnergy && energyStatus === 'live' && Number.isFinite(stillArr?.[i]) ? stillArr[i] : null,
    moveTh: Number.isFinite(moveThArr?.[i]) ? moveThArr[i] : null,
    stillTh: Number.isFinite(stillThArr?.[i]) ? stillThArr[i] : null,
  }));
  return { count, singleEnergy, scale, energyStatus, thresholdStatus, rows };
}

export const RADAR_PARAM_SPECS = {
  ld2410b: { gates: 9, basic: [['max_moving_gate', 2, 8], ['max_still_gate', 2, 8], ['unmanned_duration_s', 0, 65535]], thMax: 100 },
  ld2410c: { gates: 9, basic: [['max_moving_gate', 2, 8], ['max_still_gate', 2, 8], ['unmanned_duration_s', 0, 65535]], thMax: 100 },
  ld2412: { gates: 14, basic: [['min_gate', 1, 13], ['max_gate', 1, 13], ['unmanned_duration_s', 5, 65535], ['out_polarity', 0, 1]], thMax: 100 },
  ld2420: { gates: 16, basic: [['min_gate', 0, 15], ['max_gate', 0, 15], ['unmanned_duration_s', 0, 65535]], thMax: 1000000000 },
};

export function validateRadarParamDraft(model, draft) {
  const spec = RADAR_PARAM_SPECS[String(model || '').toLowerCase()];
  if (!spec || !draft) return { ok: false, error: 'Unsupported model' };
  for (const [key, min, max] of spec.basic) {
    if (draft[key] == null) continue;
    if (!Number.isInteger(draft[key]) || draft[key] < min || draft[key] > max) {
      return { ok: false, field: key, error: `${key}: ${min}..${max}` };
    }
  }
  if (draft.min_gate != null && draft.max_gate != null && draft.min_gate > draft.max_gate) {
    return { ok: false, field: 'min_gate', error: 'min_gate <= max_gate' };
  }
  for (const arrKey of ['move_threshold', 'still_threshold']) {
    if (!Array.isArray(draft[arrKey])) continue;
    if (draft[arrKey].length !== spec.gates) return { ok: false, field: arrKey, error: `${arrKey} length ${spec.gates}` };
    for (let i = 0; i < spec.gates; i++) {
      const v = draft[arrKey][i];
      if (!Number.isInteger(v) || v < 0 || v > spec.thMax) {
        return { ok: false, field: `${arrKey}.${i}`, error: `${arrKey}[${i}]: 0..${spec.thMax}` };
      }
    }
  }
  return { ok: true };
}
