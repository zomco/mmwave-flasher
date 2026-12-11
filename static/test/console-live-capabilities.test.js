import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { visibleMetricFields } from '../src/console/live-metrics.js';
import { consoleCopy } from '../src/console/copy.js';
import { presentation } from '../src/console/presentation.js';

test('capabilities hide unsupported placeholders, including historical and contradictory values', () => {
  const caps = [{id:'heart_rate',supported:false},{id:'distance.cm',supported:true}];
  const reading = {vitalFields:[{key:'heart_rate',state:'valid',value:70},{key:'sleep.state',state:'stale',value:null},{key:'motion.moving_energy',state:'valid',value:0}]};
  const fields = visibleMetricFields(reading, caps, {'sleep.state':{quality:'unsupported'}});
  assert.deepEqual(fields.map(f => f.key), ['motion.moving_energy','distance.cm']);
  assert.equal(fields[0].value,0);
  assert.equal(fields[1].state,'unknown');
});

test('render actual console components for LD2412, R60 and multi-target devices', async t => {
  const server = await createServer({root: fileURLToPath(new URL('..',import.meta.url)), server:{middlewareMode:true}, optimizeDeps:{noDiscovery:true}, logLevel:'error'});
  t.after(() => server.close());
  const {default: LiveMetrics} = await server.ssrLoadModule('/src/console/LiveMetrics.jsx');
  const {default: DeviceStack} = await server.ssrLoadModule('/src/console/DeviceStack.jsx');
  const props = {
    model:'ld2412',language:'zh',t:consoleCopy.zh,rows:[],
    capabilities: [{id:'distance.cm',supported:true},{id:'heart_rate',supported:false},{id:'breath_rate',supported:false},{id:'areas.occupancy',supported:false}],
    reading:{presence:'present',targets:'points',vitalFields:[
      {key:'distance.cm',state:'valid',value:60},{key:'heart_rate',state:'unsupported',value:null},
      {key:'breath_rate',state:'unsupported',value:null},{key:'sleep.state',state:'unsupported',value:null},
      {key:'motion.moving_energy',state:'valid',value:0},{key:'motion.still_energy',state:'valid',value:100},
      {key:'areas.occupancy',state:'unsupported',value:null},
    ]},
  };
  const render = p => renderToStaticMarkup(React.createElement(LiveMetrics,p));
  const ld = render(props);
  assert.match(ld,/基础数据/);
  assert.match(ld,/运动目标能量/);
  assert.match(ld,/静止目标能量/);
  assert.doesNotMatch(ld,/心率|呼吸频率|睡眠状态|不支持|metrics-enhanced/);
  assert.match(render({...props,capabilities:[],reading:{...props.reading,vitalFields:[{key:'heart_rate',state:'stale',value:null}]}}),/心率.*已过期/);
  assert.match(render({...props,model:'r60abd1',capabilities:[{id:'heart_rate',supported:true}],reading:{...props.reading,vitalFields:[{key:'heart_rate',state:'valid',value:70}]}}),/70 次\/分/);
  const multi = render({...props,capabilities:[{id:'position.xy',supported:true,max_targets:3}], rows:[{key:'0',local:[0,20],room:[1,21],quality:'valid'}]});
  assert.match(multi,/雷达坐标/);
  assert.match(multi,/房间坐标/);
  assert.match(multi,/目标数量/);

  const base={layers:{port:'open',protocol:'handshake'},sessionLive:false};
  const stack=snap => renderToStaticMarkup(React.createElement(DeviceStack,{snap,t:consoleCopy.zh,u:presentation.zh,view:{presence:'unknown'}}));
  const waiting=stack(base);
  assert.match(waiting,/data-layer="protocol" data-good="false" data-loading="true"/);
  assert.doesNotMatch(waiting,/端口名未知/);
  const failed=stack({...base,layers:{port:'closed',protocol:'no_response'}});
  assert.doesNotMatch(failed,/data-loading="true"|data-good="true"/);
});
