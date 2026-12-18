import test from 'node:test';
import assert from 'node:assert/strict';
import { radars, boards, previewRadars, safeAssetPath, parseReleaseIndex, compatibleReleases, candidateReleases, defaultRelease, verifyManifest, capabilityLines } from '../src/catalog.js';
const make = (channel = 'alpha') => ({ id: `v1.0.0-${channel}.1`, version: `v1.0.0-${channel}.1`, channel, sourceCommit: 'a'.repeat(40), publishedAt: '2026-10-12T10:00:00Z', firmware: [{ radarId: 'r60abd1', chipFamily: 'ESP32-C3', boardIds: ['esp32-c3-supermini'], manifest: `firmware/v1.0.0-${channel}.1/r60abd1-ESP32-C3/manifest.json`, manifestSha256: 'b'.repeat(64) }] });
const releaseFor = (radarId, channel = 'alpha') => ({ ...make(channel), firmware: [{ ...make(channel).firmware[0], radarId }] });

test('the model page states what a 1D radar can and cannot do', () => {
  const ld2410b = radars.find((radar) => radar.id === 'ld2410b');
  const text = capabilityLines(ld2410b, 'zh').join('\n');
  assert.match(text, /近区域/);
  assert.match(text, /没有二维多边形/);
  assert.match(text, /距离门能量/);
  assert.equal(capabilityLines(ld2410b, 'zh').some((line) => line.includes('真机验收')), true);

  const r60 = radars.find((radar) => radar.id === 'r60abd1');
  const ld2450 = radars.find((radar) => radar.id === 'ld2450');
  assert.doesNotMatch(capabilityLines(r60, 'zh').join('\n'), /速度/);
  assert.doesNotMatch(capabilityLines(r60, 'en').join('\n'), /\bspeed\b/i);
  assert.match(capabilityLines(ld2450, 'zh').join('\n'), /速度/);
});
test('only Completed 1D/2D ESP32-C3 hardware is listed', () => {
  assert.ok(radars.length);
  assert.deepEqual(radars.map((r) => r.id), ['r60abd1', 'ld2450', 'ld2410c', 'ld2410b', 'ld2420', 'ld2452', 'ld2453', 'ld2454', 'ld2411s', 'rd03e', 'ld2412']);
  assert.ok(radars.every((r) => r.status === 'Completed' && ['1D', '2D'].includes(r.dimension)));
  assert.ok(boards.every((b) => b.uart.tx === 21 && b.uart.rx === 20));
  assert.deepEqual(previewRadars(false).map((r) => r.id), radars.map((r) => r.id));
  assert.equal(previewRadars('1').some((r) => r.status !== 'Completed'), false);
});

test('the public catalog lists eleven models and the earlier ten are unchanged', () => {
  const expected = ['r60abd1', 'ld2450', 'ld2410c', 'ld2410b', 'ld2420', 'ld2452', 'ld2453', 'ld2454', 'ld2411s', 'rd03e', 'ld2412'];
  assert.equal(radars.length, 11);
  assert.deepEqual(radars.map((r) => r.id), expected);
  assert.equal(radars[8].id, 'ld2411s');
  assert.equal(radars[9].id, 'rd03e');
  assert.equal(radars[radars.length - 1].id, 'ld2412');
  assert.equal(radars[radars.length - 1].status, 'Completed');
  assert.equal(radars[radars.length - 1].dimension, '1D');
  assert.equal(radars[radars.length - 1].chipFamily, 'ESP32-C3');
  assert.equal(radars[radars.length - 1].baudRate, 115200);
  for (const id of expected.slice(0, 10)) {
    assert.ok(radars.some((r) => r.id === id && r.status === 'Completed'), `${id} must stay Completed`);
  }
});

test('LD2411S matches a formal Alpha asset', () => {
  const ld2411s = radars.find((r) => r.id === 'ld2411s');
  assert.ok(ld2411s, 'LD2411S must be in the public catalog');
  assert.equal(ld2411s.status, 'Completed');
  assert.equal(compatibleReleases([releaseFor('ld2411s', 'alpha')], ld2411s, boards[0]).length, 1);
  // A Completed model must never resolve a local candidate.
  assert.deepEqual(candidateReleases([releaseFor('ld2411s', 'local')], ld2411s, boards[0]), []);
});

test('candidate preview deduplicates promoted models and keeps local candidates explicit', () => {
  const shown = previewRadars(true);
  assert.equal(shown.length, new Set(shown.map((r) => r.id)).size, 'preview must not repeat a radar id');
  for (const id of ['ld2420', 'ld2452', 'ld2454', 'ld2411s']) {
    assert.equal(shown.filter((r) => r.id === id).length, 1, `${id} must appear exactly once`);
  }
  assert.ok(shown.some((r) => r.id === 'ld2450' && r.status === 'Completed'));
  assert.ok(shown.some((r) => r.id === 'ld2410b' && r.dimension === '1D' && r.status === 'Completed'));
  assert.ok(shown.some((r) => r.id === 'ld2420' && r.dimension === '1D' && r.status === 'Completed'));
  const previewLd2452 = shown.find((r) => r.id === 'ld2452');
  assert.ok(previewLd2452 && previewLd2452.dimension === '2D' && previewLd2452.status === 'Completed');
  assert.ok(previewLd2452.range && previewLd2452.detectionSpecs.horizontalAngle && previewLd2452.detectionSpecs.verticalAngle);
  const previewLd2454 = shown.find((r) => r.id === 'ld2454');
  assert.ok(previewLd2454 && previewLd2454.dimension === '2D' && previewLd2454.status === 'Completed');
  assert.ok(previewLd2454.range && previewLd2454.detectionSpecs.horizontalAngle && previewLd2454.detectionSpecs.verticalAngle);
  // LD2411S is promoted now, so the preview shows it as Completed and drops the candidate copy.
  const previewLd2411s = shown.find((r) => r.id === 'ld2411s');
  assert.ok(previewLd2411s && previewLd2411s.dimension === '1D' && previewLd2411s.status === 'Completed');
  assert.equal(shown.filter((r) => r.status === 'Completed').length, radars.length);

  // A genuinely unpromoted model still shows as Testing.
  const sample = shown.find((r) => r.status === 'Testing');
  assert.ok(sample, 'at least one unpromoted Testing model must remain');
  assert.equal(sample.status, 'Testing');
  assert.deepEqual(compatibleReleases([make()], sample, boards[0]), []);
  assert.deepEqual(candidateReleases([make()], sample, boards[0]), []);

  const ld2420 = radars.find((r) => r.id === 'ld2420');
  const ld2452 = radars.find((r) => r.id === 'ld2452');
  const ld2454 = radars.find((r) => r.id === 'ld2454');
  assert.deepEqual(candidateReleases([releaseFor('ld2420', 'local')], ld2420, boards[0]), []);
  assert.equal(compatibleReleases([releaseFor('ld2420')], ld2420, boards[0]).length, 1);
  assert.deepEqual(candidateReleases([releaseFor('ld2452', 'local')], ld2452, boards[0]), []);
  assert.equal(compatibleReleases([releaseFor('ld2452')], ld2452, boards[0]).length, 1);
  assert.deepEqual(candidateReleases([releaseFor('ld2454', 'local')], ld2454, boards[0]), []);
  assert.equal(compatibleReleases([releaseFor('ld2454')], ld2454, boards[0]).length, 1);
});

test('a local candidate resolves only its own Testing model', () => {
  const shown = previewRadars(true);
  // Use a model that is genuinely still Testing, not a promoted one.
  const sample = shown.find((r) => r.id === 'ld2451');
  assert.ok(sample, 'ld2451 must still be a Testing candidate');
  assert.equal(sample.status, 'Testing');
  const other = shown.find((r) => r.id === 'ld2450');
  const local = releaseFor('ld2451', 'local');
  const parsed = parseReleaseIndex({ schemaVersion: 1, releases: [local] });
  assert.equal(candidateReleases(parsed, sample, boards[0]).length, 1);
  assert.equal(candidateReleases(parsed, sample, boards[0])[0].firmware.manifest, local.firmware[0].manifest);
  assert.deepEqual(candidateReleases(parsed, other, boards[0]), []);
  assert.deepEqual(candidateReleases(parsed, sample, { ...boards[0], id: 'other', chipFamily: 'ESP32' }), []);
  assert.deepEqual(candidateReleases(parsed, sample, { ...boards[0], id: 'other' }), []);
  assert.deepEqual(compatibleReleases(parsed, sample, boards[0]), []);
  assert.equal(radars.every((r) => r.status === 'Completed'), true);
});

test('a Completed model never resolves a local candidate', () => {
  for (const radar of radars) {
    assert.equal(radar.status, 'Completed');
    assert.deepEqual(candidateReleases([releaseFor(radar.id, 'local')], radar, boards[0]), [], `${radar.id} must refuse a local candidate`);
  }
});

test('Alpha never selected implicitly', () => { assert.equal(defaultRelease([make()]), ''); assert.equal(defaultRelease([make(), make('beta')]), 'v1.0.0-beta.1'); });
test('software-only Stable is explicit and hardware-tested Stable is the default', async () => {
  const stable = { ...make('alpha'), id: 'v1.0.0', version: 'v1.0.0', channel: 'stable', hardwareTested: false, firmware: [{ ...make().firmware[0], manifest: 'firmware/v1.0.0/r60abd1-ESP32-C3/manifest.json' }] };
  assert.equal(parseReleaseIndex({ schemaVersion: 1, releases: [stable] })[0].channel, 'stable');
  assert.equal(defaultRelease([stable, make()]), '');
  assert.equal(defaultRelease([{ ...stable, hardwareTested: true, hardwareTestEvidence: 'bench' }]), '');
  assert.throws(() => parseReleaseIndex({ schemaVersion: 1, releases: [{ ...stable, hardwareTested: 1 }] }));
  const historical = JSON.stringify({ name: 'mmwave-radar.rd03e', version: 'v1.0.0', builds: [{ chipFamily: 'ESP32-C3', parts: [{ path: 'firmware.factory.bin', offset: 0 }] }] });
  const bytes = new TextEncoder().encode(historical);
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
  const rd03e = { version: 'v1.0.0', binaryVersion: 'v1.0.0', firmware: { radarId: 'rd03e', chipFamily: 'ESP32-C3', manifest: 'firmware/v1.0.0/rd03e-ESP32-C3/manifest.json', manifestSha256: hash } };
  assert.match(await verifyManifest(rd03e, 'https://example.test/'), /rd03e-ESP32-C3/);
  await assert.rejects(() => verifyManifest({ ...rd03e, firmware: { ...rd03e.firmware, radarId: 'ld2450', manifest: 'firmware/v1.0.0/ld2450-ESP32-C3/manifest.json' } }, 'https://example.test/'));
  globalThis.fetch = previousFetch;
  await assert.rejects(() => verifyManifest({
    version: 'v1.0.0',
    binaryVersion: 'v1.0.0',
    firmware: { radarId: 'r60abd1', chipFamily: 'ESP32-C3', manifest: 'firmware/v1.0.0/ld2450-ESP32-C3/manifest.json', manifestSha256: 'a'.repeat(64) },
  }, 'https://example.test/'));
  assert.throws(() => parseReleaseIndex({ schemaVersion: 1, releases: [{ ...stable, version: 'v1.0.0-stable.1', id: 'v1.0.0-stable.1' }] }));
});
test('local candidate stays explicit and unpublished', () => { const local = make('local'); assert.equal(parseReleaseIndex({ schemaVersion: 1, releases: [local] })[0].channel, 'local'); assert.equal(defaultRelease([local, make()]), ''); assert.throws(() => parseReleaseIndex({ schemaVersion: 1, releases: [{ ...local, channel: 'beta' }] })); });
test('incompatible or unaccepted hardware cannot get a release', () => { assert.equal(compatibleReleases([make()], radars[0], boards[0]).length, 1); assert.deepEqual(compatibleReleases([make()], { ...radars[0], status: 'Testing' }, boards[0]), []); assert.deepEqual(compatibleReleases([make()], radars[0], { ...boards[0], id: 'other' }), []); });
test('invalid, duplicate or traversing release data fails closed', () => { const r = make(); assert.equal(parseReleaseIndex({ schemaVersion: 1, releases: [r] }).length, 1); for (const data of [{}, [], { schemaVersion: 1, releases: [r, r] }, { schemaVersion: 1, releases: [{ ...r, channel: 'nightly' }] }, { schemaVersion: 1, releases: [{ ...r, firmware: [{ ...r.firmware[0], manifest: '../firmware.json' }] }] }]) assert.throws(() => parseReleaseIndex(data)); for (const path of ['../x', '/x', 'https://a/b', 'a/%2e%2e/b', 'a/./b']) assert.equal(safeAssetPath(path), false); });
test('manifest checksum, version and flash parts are verified', async (t) => {
  const r = { ...make(), firmware: make().firmware[0] };
  const manifest = { version: r.version, builds: [{ chipFamily: 'ESP32-C3', parts: [{ path: 'firmware.factory.bin', offset: 0 }] }] };
  const body = JSON.stringify(manifest);
  r.firmware.manifestSha256 = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))).toString('hex');
  t.mock.method(globalThis, 'fetch', async () => new Response(body));
  assert.match(await verifyManifest(r, 'https://example.com/mmwave/'), /^https:\/\/example.com\/mmwave\/firmware\//);
  await assert.rejects(verifyManifest({ ...r, binaryVersion: 'wrong' }, 'https://example.com/'));
  await assert.rejects(verifyManifest({ ...r, firmware: { ...r.firmware, manifestSha256: '0'.repeat(64) } }, 'https://example.com/'));
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
  await assert.rejects(verifyManifest(r, 'https://example.com/'), /Manifest unavailable/);
  const empty = JSON.stringify({ version: r.version, builds: [{ chipFamily: 'ESP32-C3', parts: [] }] });
  r.firmware.manifestSha256 = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(empty))).toString('hex');
  t.mock.method(globalThis, 'fetch', async () => new Response(empty));
  await assert.rejects(verifyManifest(r, 'https://example.com/'), /Invalid flash manifest/);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 200 }));
  r.firmware.manifestSha256 = Buffer.from(await crypto.subtle.digest('SHA-256', new Uint8Array())).toString('hex');
  await assert.rejects(verifyManifest(r, 'https://example.com/'), /Invalid flash manifest/);
});
