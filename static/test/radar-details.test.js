import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { copy } from '../src/content.js';
import { radars, previewRadars } from '../src/catalog.js';

test('R60ABD1 specifications use documented reporting interval, not protocol units as resolution', () => {
  const radar = radars.find((item) => item.id === 'r60abd1');
  assert.equal(radar.range, null);
  for (const key of ['horizontalAngle', 'verticalAngle', 'rangeResolution', 'angleResolution']) {
    assert.equal(radar.detectionSpecs[key], null);
  }
  assert.deepEqual(radar.detectionSpecs.positionInterval, { zh: '2 s', en: '2 s' });
  assert.match(radar.specificationSource.label.zh, /V3\.4.*6.*DP5/);
});

test('LD2410B specifications keep verified manual figures and mark unstated fields Unknown', () => {
  const radar = radars.find((item) => item.id === 'ld2410b');
  assert.ok(radar);
  assert.equal(radar.dimension, '1D');
  assert.equal(radar.power, '5V');
  assert.equal(radar.baudRate, 256000);
  assert.equal(radar.imageStatus, 'reference-concept');
  assert.match(radar.range.en, /0\.75–6 m/);
  assert.match(radar.detectionSpecs.rangeResolution.en, /0\.75 m/);
  for (const key of ['horizontalAngle', 'verticalAngle', 'angleResolution', 'positionInterval']) {
    assert.equal(radar.detectionSpecs[key], null);
  }
  assert.match(radar.specificationSource.label.zh, /V1\.09.*V1\.07/);
  assert.match(radar.cardDocs, /docs\/ld2410b$/);
});

test('LD2420 specifications match V1.3.2 manual figures, keep accuracy separate from resolution and angular resolution Unknown', () => {
  const radar = radars.find((item) => item.id === 'ld2420');
  assert.ok(radar);
  assert.equal(radar.name, 'LD2420');
  assert.equal(radar.dimension, '1D');
  assert.equal(radar.chipFamily, 'ESP32-C3');
  assert.equal(radar.power, '3V3');
  assert.equal(radar.baudRate, 115200);
  assert.equal(radar.imageStatus, 'reference-concept');
  assert.match(radar.range.en, /0\.2–8 m/);
  assert.match(radar.detectionSpecs.horizontalAngle.en, /±60°/);
  assert.match(radar.detectionSpecs.verticalAngle.en, /±60°/);
  assert.match(radar.detectionSpecs.rangeResolution.en, /0\.70 m/);
  assert.match(radar.detectionSpecs.positionInterval.en, /10 Hz/);
  assert.equal(radar.detectionSpecs.angleResolution, null);
  assert.match(radar.specificationNote.zh, /0\.2 m.*0\.70 m.*±0\.35 m/);
  assert.match(radar.specificationSource.label.zh, /V1\.3\.2/);
  assert.match(radar.docs, /docs\/ld2420$/);
  assert.match(radar.cardDocs, /docs\/ld2420$/);
});

test('LD2452 specifications match V1.4 manual figures, keep accuracy separate from resolution and angular resolution Unknown', async (t) => {
  const radar = radars.find((item) => item.id === 'ld2452');
  assert.ok(radar);
  assert.equal(radar.name, 'LD2452');
  assert.equal(radar.dimension, '2D');
  assert.equal(radar.chipFamily, 'ESP32-C3');
  assert.equal(radar.power, '5V');
  assert.equal(radar.baudRate, 9600);
  assert.equal(radar.imageStatus, 'reference-concept');
  assert.match(radar.range.en, /6 m/);
  assert.match(radar.detectionSpecs.horizontalAngle.en, /±60°/);
  assert.match(radar.detectionSpecs.verticalAngle.en, /±30°/);
  assert.match(radar.detectionSpecs.rangeResolution.en, /0\.72 m/);
  assert.match(radar.detectionSpecs.positionInterval.en, /10 Hz/);
  assert.equal(radar.detectionSpecs.angleResolution, null);
  assert.match(radar.specificationNote.zh, /0\.72 m.*0\.15 m.*2–20°/);
  assert.match(radar.specificationSource.label.zh, /V1\.4/);
  assert.match(radar.powerNote.zh, /3\.3V.*5V|5V.*3\.3V/);
  assert.match(radar.docs, /docs\/ld2452$/);
  assert.match(radar.cardDocs, /docs\/ld2452$/);

  const previewEntry = previewRadars(true).find((item) => item.id === 'ld2452');
  assert.deepEqual(previewEntry, radar);

  const { boards } = await import('../src/catalog.js');
  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL('../', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    logLevel: 'error',
  });
  t.after(() => server.close());
  const { default: RadarDetails } = await server.ssrLoadModule('/src/RadarDetails.jsx');
  const { Wiring } = await server.ssrLoadModule('/src/App.jsx');
  for (const language of ['zh', 'en']) {
    const detailsHtml = renderToStaticMarkup(React.createElement(RadarDetails, { radar: previewEntry, language, t: copy[language] }));
    assert.equal(detailsHtml.split(`>${copy[language].specs.unknown}</dd>`).length - 1, 1);
    assert.equal(/尚未按手册逐项核验|have not been checked against the manual/.test(detailsHtml), false);
    assert.ok(detailsHtml.includes('±60°'));
    assert.ok(detailsHtml.includes('±30°'));
    assert.ok(detailsHtml.includes('0.72 m'));
  }
  const wiringZh = renderToStaticMarkup(React.createElement(Wiring, { radar, board: boards[0], t: copy.zh, language: 'zh' }));
  assert.ok(wiringZh.includes('9600 bps'));
  assert.ok(wiringZh.includes('3V3 不接本型号电源'));
  const wiringEn = renderToStaticMarkup(React.createElement(Wiring, { radar, board: boards[0], t: copy.en, language: 'en' }));
  assert.ok(wiringEn.includes('3V3 not used for this radar supply'));
});

test('LD2454 specifications match V1.00 manual figures, distinguish 8 m spec vs 6 m diagram and mark unpublished fields Unknown', async (t) => {
  const radar = radars.find((item) => item.id === 'ld2454');
  assert.ok(radar);
  assert.equal(radar.name, 'LD2454');
  assert.equal(radar.dimension, '2D');
  assert.equal(radar.chipFamily, 'ESP32-C3');
  assert.equal(radar.power, '5V');
  assert.equal(radar.baudRate, 256000);
  assert.equal(radar.imageStatus, 'reference-concept');
  assert.match(radar.range.en, /8 m spec.*6 m/);
  assert.match(radar.detectionSpecs.horizontalAngle.en, /±60°/);
  assert.match(radar.detectionSpecs.verticalAngle.en, /±30°/);
  assert.equal(radar.detectionSpecs.rangeResolution, null);
  assert.equal(radar.detectionSpecs.angleResolution, null);
  assert.match(radar.detectionSpecs.positionInterval.en, /10 Hz/);
  assert.match(radar.specificationSource.label.zh, /V1\.00/);
  assert.match(radar.powerNote.zh, /J1.*5V.*J2.*3\.3V.*3\.3V TTL/s);
  assert.match(radar.docs, /docs\/ld2454$/);
  assert.match(radar.cardDocs, /docs\/ld2454$/);

  const previewEntry = previewRadars(true).find((item) => item.id === 'ld2454');
  assert.deepEqual(previewEntry, radar);

  const { boards } = await import('../src/catalog.js');
  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL('../', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    logLevel: 'error',
  });
  t.after(() => server.close());
  const { default: RadarDetails } = await server.ssrLoadModule('/src/RadarDetails.jsx');
  const { Wiring } = await server.ssrLoadModule('/src/App.jsx');
  for (const language of ['zh', 'en']) {
    const detailsHtml = renderToStaticMarkup(React.createElement(RadarDetails, { radar: previewEntry, language, t: copy[language] }));
    assert.equal(detailsHtml.split(`>${copy[language].specs.unknown}</dd>`).length - 1, 2);
    assert.equal(/尚未按手册逐项核验|have not been checked against the manual/.test(detailsHtml), false);
    assert.ok(detailsHtml.includes('±60°'));
    assert.ok(detailsHtml.includes('±30°'));
    assert.ok(detailsHtml.includes('10 Hz'));
  }
  const wiringZh = renderToStaticMarkup(React.createElement(Wiring, { radar, board: boards[0], t: copy.zh, language: 'zh' }));
  assert.ok(wiringZh.includes('256000 bps'));
  assert.ok(wiringZh.includes('3V3 不接本型号电源'));
  assert.ok(wiringZh.includes('3.3V TTL'));
  const wiringEn = renderToStaticMarkup(React.createElement(Wiring, { radar, board: boards[0], t: copy.en, language: 'en' }));
  assert.ok(wiringEn.includes('3V3 not used for this radar supply'));
  assert.ok(wiringEn.includes('3.3V TTL'));
});

test('Wiring displays 3V3 and warns against 5V for LD2420 vs 3V3 unused note for 5V models', async (t) => {
  const { boards } = await import('../src/catalog.js');
  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL('../', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    logLevel: 'error',
  });
  t.after(() => server.close());
  const { Wiring } = await server.ssrLoadModule('/src/App.jsx');
  const ld2420 = radars.find((item) => item.id === 'ld2420');
  const ld2410b = radars.find((item) => item.id === 'ld2410b');
  const zhHtml = renderToStaticMarkup(React.createElement(Wiring, { radar: ld2420, board: boards[0], t: copy.zh, language: 'zh' }));
  assert.ok(zhHtml.includes('115200 bps'));
  assert.ok(zhHtml.includes('5V 不接本型号电源'));
  assert.equal(zhHtml.includes('3V3 不接本型号电源'), false);
  const enHtml = renderToStaticMarkup(React.createElement(Wiring, { radar: ld2420, board: boards[0], t: copy.en, language: 'en' }));
  assert.ok(enHtml.includes('5V not used for this radar supply'));
  const bHtml = renderToStaticMarkup(React.createElement(Wiring, { radar: ld2410b, board: boards[0], t: copy.zh, language: 'zh' }));
  assert.ok(bHtml.includes('256000 bps'));
  assert.ok(bHtml.includes('3V3 不接本型号电源'));
});

test('radar details show all fields, localize unknowns and retain documented values', async (t) => {
  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL('../', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    logLevel: 'error',
  });
  t.after(() => server.close());
  const { default: RadarDetails } = await server.ssrLoadModule('/src/RadarDetails.jsx');
  const render = (radar, language) => renderToStaticMarkup(React.createElement(RadarDetails, { radar, language, t: copy[language] }));
  for (const language of ['zh', 'en']) {
    const html = render(radars[0], language);
    assert.equal((html.match(/<dt /g) || []).length, 6);
    assert.equal(html.split(`>${copy[language].specs.unknown}</dd>`).length - 1, 5);
    assert.ok(html.includes('>2 s</dd>'));
    assert.ok(html.includes(radars[0].specificationSource.url));
    assert.ok(html.includes(copy[language].docs));
    assert.ok(html.includes('data-shape="cone"'));
    assert.ok(html.includes('data-period-ms="2000"'));
    const missing = render({ ...radars[0], detectionGeometry: {} }, language);
    assert.equal(missing.split(`>${copy[language].specs.unknown}</dd>`).length - 1, 6);
    const known = render({ ...radars[0], dimension: '1D', detectionGeometry: { rangeMaxM: 6, horizontalFovDeg: 120, rangeResolutionM: 0.72, reportIntervalMs: 100 } }, language);
    for (const value of ['≤ 6 m', '±60°', '0.72 m']) assert.ok(known.includes(`>${value}</dd>`));
    assert.ok(known.includes('data-shape="fan"'));
    assert.ok(known.includes('data-period-ms="100"'));
  }
});
