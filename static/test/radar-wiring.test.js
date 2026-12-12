import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { radars } from '../src/catalog.js';

test('model wiring preserves crossed UART, selected supply and unconnected optional pins', async t => {
  const server = await createServer({
    configFile:false, root:fileURLToPath(new URL('../',import.meta.url)),
    server:{middlewareMode:true,hmr:false,ws:false,watch:null},
    optimizeDeps:{noDiscovery:true},logLevel:'error',
  });
  t.after(()=>server.close());
  const {default: RadarWiring, radarConnections} = await server.ssrLoadModule('/src/RadarWiring.jsx');
  for (const radar of radars) {
    const rows = radarConnections(radar);
    assert.equal(rows.length,4);
    assert.equal(rows[0].from,'GPIO21 · TX');
    assert.equal(rows[0].to,radar.wiring.rxPin);
    assert.equal(rows[1].from,'GPIO20 · RX');
    assert.equal(rows[1].to,radar.wiring.txPin);
    assert.equal(rows[3].from,['ld2420','ld2453'].includes(radar.id)?'3V3':'5V');
    for (const language of ['zh','en']) {
      const html = renderToStaticMarkup(React.createElement(RadarWiring,{radar,language,compact:true}));
      for (const pin of radar.wiring.optional) {
        assert.ok(html.includes(pin.pin));
        assert.ok(html.includes(language==='zh'?'悬空':'Unconnected'));
      }
      assert.doesNotMatch(html, /<input|<select/, 'optional pins are not silently assigned to a GPIO');
    }
  }
  const get = id => radars.find(r=>r.id===id);
  assert.match(get('ld2450').wiring.optional[0].description.zh,/V2.05/);
  assert.match(get('ld2411s').wiring.optional[0].description.zh,/预留/);
  assert.match(get('rd03e').wiring.optional[0].description.zh,/不能假定/);
  assert.match(get('ld2412').wiring.note.zh,/不可同时/);
  assert.equal(get('ld2420').wiring.txPin,'OT1 (TX)');
});
