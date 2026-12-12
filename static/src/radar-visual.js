// Defaults affect drawing only, never the published hardware specifications.
export const visualDefaults = {
  rangeMaxM: 6, horizontalFovDeg: 120, verticalFovDeg: 60,
  rangeResolutionM: 0.75, angularResolutionDeg: 15, reportIntervalMs: 1000,
};

export function radarVisual(radar) {
  const source = radar.detectionGeometry || {};
  const known = {};
  for (const key of Object.keys(visualDefaults)) {
    const value = source[key];
    known[key] = Number.isFinite(value) && value > 0 ? value : null;
  }
  known.rangeMinM = Number.isFinite(source.rangeMinM) && source.rangeMinM >= 0
    && source.rangeMinM < known.rangeMaxM ? source.rangeMinM : null;
  const drawing = Object.fromEntries(Object.entries(visualDefaults).map(([key, value]) => [key, known[key] ?? value]));
  known.coverageFovDeg = Number.isFinite(source.coverageFovDeg) && source.coverageFovDeg > 0 ? source.coverageFovDeg : null;
  // A planar sketch may use a documented overall coverage angle, but must not
  // relabel it as a verified horizontal or vertical specification.
  if (radar.dimension === '1D' && known.horizontalFovDeg === null && known.coverageFovDeg !== null) {
    drawing.horizontalFovDeg = known.coverageFovDeg;
  }
  // Bound rendering complexity without changing textual specifications.
  drawing.horizontalFovDeg = Math.min(170, drawing.horizontalFovDeg);
  drawing.verticalFovDeg = Math.min(150, drawing.verticalFovDeg);
  return { known, drawing, assumed: Object.keys(visualDefaults).filter(key => known[key] === null) };
}

export const featureLabels = {
  zh: { heart: '心率', breathing: '呼吸频率', sleep: '睡眠', multiTarget: '多目标检测', motionEnergy: '动静能量', microMotion: '微动检测' },
  en: { heart: 'Heart rate', breathing: 'Breathing', sleep: 'Sleep', multiTarget: 'Multi-target', motionEnergy: 'Motion energy', microMotion: 'Micro-motion' },
};

export function radarFeatureLabels(radar, language) {
  const labels = featureLabels[language] || featureLabels.en;
  return (radar.advancedFeatures || []).filter(key => labels[key]).map(key => labels[key]);
}
