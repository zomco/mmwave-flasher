import test from 'node:test';
import assert from 'node:assert/strict';
import { radars } from '../src/catalog.js';
import { radarVisual, radarFeatureLabels } from '../src/radar-visual.js';

test('drawing defaults never fill unknown hardware specifications', () => {
  const {known, drawing, assumed} = radarVisual({detectionGeometry:{rangeMaxM:NaN, horizontalFovDeg:-5, reportIntervalMs:0}});
  assert.equal(known.rangeMaxM,null);
  assert.equal(known.horizontalFovDeg,null);
  assert.equal(known.reportIntervalMs,null);
  assert.equal(drawing.rangeMaxM,6);
  assert.equal(drawing.reportIntervalMs,1000);
  assert.ok(assumed.includes('rangeMaxM'));
});

test('catalog drawing values retain verified range, angle and reporting cadence', () => {
  const specs = id => radarVisual(radars.find(r => r.id === id));
  assert.equal(specs('r60abd1').known.rangeMaxM,null);
  assert.equal(specs('r60abd1').drawing.reportIntervalMs,2000);
  assert.equal(specs('ld2452').known.horizontalFovDeg,120);
  assert.equal(specs('ld2452').known.verticalFovDeg,60);
  assert.equal(specs('ld2452').drawing.rangeResolutionM,0.72);
  assert.equal(specs('ld2420').drawing.rangeMaxM,8);
  assert.equal(specs('ld2454').drawing.reportIntervalMs,100);
  assert.equal(specs('ld2453').known.rangeMaxM,6);
  assert.equal(specs('ld2453').drawing.horizontalFovDeg,80);
  assert.deepEqual(radarFeatureLabels(radars.find(r=>r.id==='r60abd1'),'zh'),['心率','呼吸频率','睡眠']);
  assert.deepEqual(radarFeatureLabels(radars.find(r=>r.id==='ld2450'),'zh'),['多目标检测']);
  assert.equal(radarFeatureLabels(radars.find(r=>r.id==='ld2412'),'zh').includes('心率'),false);
});

test('overall field of view draws a sector without inventing separate axis measurements', () => {
  for (const [id, angle] of [['ld2410b',120], ['ld2410c',120], ['ld2412',150]]) {
    const {known, drawing} = radarVisual(radars.find(r => r.id === id));
    assert.equal(known.horizontalFovDeg,null);
    assert.equal(known.verticalFovDeg,null);
    assert.equal(known.coverageFovDeg,angle);
    assert.equal(drawing.horizontalFovDeg,angle);
  }
  const ld2450 = radarVisual(radars.find(r=>r.id==='ld2450'));
  assert.equal(ld2450.known.verticalFovDeg,70);
  assert.equal(ld2450.known.rangeResolutionM,null, 'sample-frame 320 mm is not a fixed hardware specification');
  const ld2411s = radarVisual(radars.find(r=>r.id==='ld2411s'));
  assert.equal(ld2411s.known.horizontalFovDeg,90, 'use the documented Fig. 6 mounting orientation');
  assert.equal(ld2411s.known.verticalFovDeg,40);
  assert.equal(ld2411s.known.rangeResolutionM,0.75, 'manual p. 9 states physical resolution');
});
