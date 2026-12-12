import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { copy } from '../src/content.js';
import { radars } from '../src/catalog.js';
import { presentation } from '../src/console/presentation.js';
import { consoleCopy } from '../src/console/copy.js';

test('setup guides stay truthful when wifi scan is unsupported and disclose 1D / card requirements', () => {
  for (const lang of ['zh', 'en']) {
    const t = copy[lang];
    const [connectTitle, connectBody] = t.guide[0];
    const [, cardBody] = t.guide[2];
    const [, bindBody] = t.guide[3];
    const [, verifyBody] = t.guide[6];
    assert.ok(connectTitle);
    assert.doesNotMatch(connectBody, /手动填写 2\.4 GHz|type the 2\.4 GHz name/i);
    assert.match(connectBody, /192\.168\.4\.1/);
    assert.match(connectBody, /BLE|Improv/i);
    assert.match(connectBody, /扫描|scan/i);
    assert.match(connectBody, /MWCP/);
    assert.match(cardBody, /LD2410C/);
    assert.match(cardBody, /LD2410B/);
    assert.match(cardBody, /LD2420/);
    assert.doesNotMatch(cardBody, /C14-R1/i);
    assert.match(cardBody, /未知.*修复|unknown\/unavailable fix/i);
    assert.match(cardBody, /新版卡片|newer card release/i);
    assert.match(bindBody, /detection_distance/);
    assert.match(bindBody, /\bdistance\b/);
    assert.match(bindBody, /mmwave-fusion/);
    assert.match(verifyBody, /LD2410C/);
    assert.match(verifyBody, /LD2410B/);
    assert.match(verifyBody, /LD2420/);
    assert.match(t.oneDGuide, /LD2410C/);
    assert.match(t.oneDGuide, /LD2410B/);
    assert.match(t.oneDGuide, /LD2420/);
    assert.match(t.oneDGuide, /\bdistance\b/);
    assert.match(t.oneDGuide, /MWCP/);
    assert.match(cardBody, /LD2452/);
    assert.match(cardBody, /LD2454/);
    assert.match(bindBody, /LD2452/);
    assert.match(bindBody, /LD2454/);
    assert.match(bindBody, /frame_entity/);
    assert.match(bindBody, /zone_polygon/);
    assert.match(bindBody, /日常卡片|everyday card view/i);
    assert.match(bindBody, /实时验证|Live View/i);
    assert.match(verifyBody, /LD2452/);
    assert.match(verifyBody, /LD2454/);
    assert.match(verifyBody, /presence_timeout/);
  }
});

test('Network HA setup links LD2452 card docs and emits schema-aligned frame_entity YAML example', async (t) => {
  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL('../', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    logLevel: 'error',
  });
  t.after(() => server.close());
  const { default: Guide } = await server.ssrLoadModule('/src/console/HomeAssistantSetup.jsx');
  const ld2452 = radars.find((item) => item.id === 'ld2452');
  assert.ok(ld2452);
  const html = renderToStaticMarkup(React.createElement(Guide, { model: ld2452.id, language: 'zh' }));
  assert.ok(html.includes('https://my.home-assistant.io/redirect/config_flow_start/?domain=esphome'));
  assert.equal(html.includes('/redirect/config_flow/?'), false);
  assert.ok(html.includes('https://github.com/zomco/mmwave-card/tree/main/docs/ld2452'));
  assert.ok(html.includes('radar_model: ld2452'));
  assert.ok(html.includes('presence_entity: binary_sensor.REPLACE_presence'));
  assert.ok(html.includes('frame_entity: sensor.REPLACE_target_frame'));
  assert.ok(html.includes('polygon_entity: text.REPLACE_polygon_config'));
});

test('Network HA setup links LD2454 card docs and emits schema-aligned frame_entity and zone_polygon YAML example', async (t) => {
  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL('../', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    logLevel: 'error',
  });
  t.after(() => server.close());
  const { default: Guide } = await server.ssrLoadModule('/src/console/HomeAssistantSetup.jsx');
  const ld2454 = radars.find((item) => item.id === 'ld2454');
  assert.ok(ld2454);
  const html = renderToStaticMarkup(React.createElement(Guide, { model: ld2454.id, language: 'zh' }));
  assert.ok(html.includes('https://github.com/zomco/mmwave-card/tree/main/docs/ld2454'));
  assert.ok(html.includes('radar_model: ld2454'));
  assert.ok(html.includes('presence_entity: binary_sensor.REPLACE_presence'));
  assert.ok(html.includes('frame_entity: sensor.REPLACE_target_frame'));
  assert.ok(html.includes('polygon_entity: text.REPLACE_zone_polygon'));
});

test('ConsoleView renders 1D axis cleanly without a manual SSID input box when scan is UNSUPPORTED', async (t) => {
  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL('../', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    logLevel: 'error',
  });
  t.after(() => server.close());
  const { default: ConsoleView } = await server.ssrLoadModule('/src/console/ConsoleView.jsx');
  const snapshot = {
    phase: 'online',
    sessionLive: true,
    generation: 1,
    sessionId: 1,
    bootId: '0'.repeat(32),
    simulation: false,
    layers: { port: 'open', protocol: 'online', radar: 'healthy', data: 'live', config: 'idle' },
    identity: {
      device_id: 'aabbccddeeff',
      configured_model: 'ld2410c',
      dimension: '1D',
      firmware_version: 'v0.0.0-alpha.999',
      release_channel: 'alpha',
    },
    capabilities: [
      { id: 'wifi', supported: true },
      { id: 'wifi.scan', supported: false },
      { id: 'wifi.provision', supported: true },
    ],
    telemetry: null,
    status: { uptime_ms: 10 },
    configItems: [],
    wifi: { state: 'disconnected', current: true },
    wifiTask: null,
    wifiScan: { phase: 'failed', reason: 'UNSUPPORTED', items: [] },
    draft: {},
    saved: {},
    fieldErrors: {},
    save: { phase: 'idle', message: '' },
    logs: [],
    diagnostics: {},
  };
  const session = {
    subscribe: () => () => {},
    snapshot: () => snapshot,
    observationView: () => ({ presence: 'absent', targets: 'clear', vitals: 'none', vitalFields: [], live: true, historical: false }),
    localChanges: () => ({}),
    supports: () => false,
    feature: () => null,
    refreshWifiStatus: async () => ({ ok: true }),
  };

  for (const lang of ['zh', 'en']) {
    const html = renderToStaticMarkup(React.createElement(ConsoleView, {
      language: lang,
      session,
      snapshot,
      support: { ok: true, supported: true },
      onConnect: async () => ({ ok: true }),
      onDisconnect: async () => ({ ok: true }),
      busy: false,
    }));
    assert.ok(html.includes(presentation[lang].rangeOnly));
    assert.equal(html.includes('wifi-credentials'), false);
    assert.ok(presentation[lang].scanUnsupported);
    assert.ok(consoleCopy[lang]);
  }
});
