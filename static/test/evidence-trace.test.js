import test from 'node:test';
import assert from 'node:assert/strict';
import { ConsoleSession } from '../src/console/session.js';

test('session trace records a boot change without the raw boot id', () => {
  const session = new ConsoleSession({});
  session.layers.protocol = 'online';
  session.client = {
    bootId: 'boot-secret-a',
    sessionLive: true,
    evidence() {
      return { sessionLive: true, decisions: [{ verdict: 'renew' }] };
    },
  };
  const first = session.trace();
  assert.equal(first.protocol, 'online');
  assert.equal(first.boot_ref, 1);
  assert.equal(first.boot_changed, false);
  assert.equal(first.client.decisions[0].verdict, 'renew');
  assert.equal(JSON.stringify(first).includes('boot-secret-a'), false);
  session.client.bootId = 'boot-secret-b';
  const second = session.trace();
  assert.equal(second.boot_ref, 2);
  assert.equal(second.boot_changed, true);
  assert.equal(JSON.stringify(second).includes('boot-secret'), false);
  const exported = JSON.stringify(session.diagnosticExport());
  assert.equal(exported.includes('boot-secret'), false);
});
