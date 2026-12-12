import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { copy } from '../src/content.js';
import { radars, boards, compatibleReleases, parseReleaseIndex, defaultRelease } from '../src/catalog.js';

const root = fileURLToPath(new URL('../', import.meta.url));

function releaseFor(radarId) {
  return {
    id: 'v0.0.0-alpha.0',
    version: 'v0.0.0-alpha.0',
    channel: 'alpha',
    sourceCommit: 'e'.repeat(40),
    publishedAt: '2026-12-03T00:00:00Z',
    firmware: [{
      radarId,
      chipFamily: 'ESP32-C3',
      boardIds: ['esp32-c3-supermini'],
      manifest: `firmware/v0.0.0-alpha.0/${radarId}-ESP32-C3/manifest.json`,
      manifestSha256: 'a'.repeat(64),
    }],
  };
}

test('LD2453 is a 2D catalog entry and only its own manifest is selectable', () => {
  const radar = radars.find((item) => item.id === 'ld2453');
  assert.ok(radar);
  assert.equal(radar.dimension, '2D');
  assert.equal(radar.status, 'Completed');
  assert.equal(radar.chipFamily, 'ESP32-C3');
  assert.equal(radar.baudRate, 256000);
  assert.equal(radar.power, '3V3');
  assert.equal(radar.detectionSpecs.verticalAngle.en, '±30°');
  assert.equal(radar.detectionSpecs.rangeResolution.en, '0.72 m');
  assert.match(radar.detectionSpecs.horizontalAngle.en, /±40°/);
  assert.doesNotMatch(`${radar.description.zh} ${radar.description.en} ${radar.limitations.zh} ${radar.limitations.en}`, /拟议|维护者批准|本轮|proposed isolated|maintainer approval/i);
  assert.equal(boards[0].uart.tx, 21);
  assert.equal(boards[0].uart.rx, 20);
  const parsed = parseReleaseIndex({ schemaVersion: 1, releases: [releaseFor('ld2453')] });
  const matched = compatibleReleases(parsed, radar, boards[0]);
  assert.equal(matched.length, 1);
  assert.equal(matched[0].firmware.manifest, 'firmware/v0.0.0-alpha.0/ld2453-ESP32-C3/manifest.json');
  const other = radars.find((item) => item.id === 'ld2454');
  assert.deepEqual(compatibleReleases(parsed, other, boards[0]), []);
  assert.equal(defaultRelease(parsed), '');
});

test('LD2453 guide and wiring render the checked split entities without opening a serial port', async (t) => {
  const hadWindow = typeof globalThis.window !== 'undefined';
  const previousWindow = globalThis.window;
  if (!hadWindow) globalThis.window = { isSecureContext: false };
  assert.equal(Boolean(globalThis.navigator && globalThis.navigator.serial), false);
  const server = await createServer({
    configFile: false,
    root,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    logLevel: 'error',
  });
  t.after(() => {
    if (!hadWindow) globalThis.window = previousWindow;
    return server.close();
  });
  const radar = radars.find((item) => item.id === 'ld2453');
  const { Wiring, Flash } = await server.ssrLoadModule('/src/App.jsx');
  const { default: Guide } = await server.ssrLoadModule('/src/console/HomeAssistantSetup.jsx');
  const guide = renderToStaticMarkup(React.createElement(Guide, { model: radar.id, language: 'zh' }));
  assert.match(guide, /radar_model: ld2453/);
  assert.match(guide, /presence_entity: binary_sensor.REPLACE_presence/);
  assert.match(guide, /target_1_x_entity: sensor.REPLACE_target_1_x/);
  assert.match(guide, /target_1_y_entity: sensor.REPLACE_target_1_y/);
  assert.match(guide, /卡片配置说明/);
  assert.doesNotMatch(guide, /C40|不另发卡片版本|no separate card release/);
  const example = guide.slice(guide.lastIndexOf('<code>'), guide.lastIndexOf('</code>'));
  assert.match(example, /radar_model: ld2453/);
  assert.doesNotMatch(example, /room_x/);
  const wiring = renderToStaticMarkup(React.createElement(Wiring, { radar, board: boards[0], t: copy.zh, language: 'zh' }));
  assert.match(wiring, /UART_TX · GPIO21/);
  assert.match(wiring, /UART_RX · GPIO20/);
  assert.match(wiring, /256000 bps/);
  assert.match(wiring, /5V 不接本型号电源/);
  assert.match(wiring, /3\.3 V/);
  const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  assert.equal(source.includes('navigator.serial ='), false);
  const flash = renderToStaticMarkup(React.createElement(Flash, {
    radar, board: boards[0], t: copy.zh, portHeld: false, blockedMessage: '', candidateMode: false,
  }));
  assert.match(flash, /disabled/);
  assert.equal(flash.includes('esp-web-install-button'), false);
  assert.equal(flash.includes('manifest='), false);
  assert.equal(Boolean(globalThis.navigator && globalThis.navigator.serial), false);
});
