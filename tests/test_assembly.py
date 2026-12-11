"""Offline release assembly regression tests; never access devices."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('assemble', ROOT / 'scripts/assemble.py')
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)

PROJECT_NAMES = {
    'r60abd1': 'R60ABD1',
    'ld2450': 'mmwave.ld2450',
    'ld2410c': 'mmwave.ld2410c',
    'ld2410b': 'mmwave.ld2410b',
    'ld2420': 'mmwave.ld2420',
    'ld2452': 'mmwave.ld2452',
    'ld2453': 'mmwave.ld2453',
    'ld2454': 'mmwave.ld2454',
    'ld2411s': 'mmwave.ld2411s',
    'rd03e': 'mmwave-radar.rd03e',
    'ld2412': 'mmwave.ld2412',
}


def initial_factory_bytes(model_id):
    return b'factory' if model_id == 'r60abd1' else f'{model_id}-factory'.encode('ascii')


def initial_ota_bytes(model_id):
    return b'ota' if model_id == 'r60abd1' else f'{model_id}-ota'.encode('ascii')


class AssemblyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.version = 'v1.0.0-alpha.1'
        firmware_models, _ = r.firmware.catalog()
        storefront_models, _ = r.catalog()
        self.target_ids = [m['id'] for m in firmware_models]
        storefront_ids = [m['id'] for m in storefront_models]
        self.assertGreaterEqual(len(self.target_ids), 2)
        self.assertEqual(len(self.target_ids), len(set(self.target_ids)))
        self.assertEqual(storefront_ids, self.target_ids)
        self.assertTrue({'r60abd1', 'ld2450', 'ld2410c'}.issubset(self.target_ids))
        if 'ld2412' in self.target_ids:
            self.assertEqual(self.target_ids, ['r60abd1', 'ld2450', 'ld2410c', 'ld2410b', 'ld2420', 'ld2452', 'ld2453', 'ld2454', 'ld2411s', 'rd03e', 'ld2412'])
        elif 'rd03e' in self.target_ids:
            self.assertEqual(self.target_ids, ['r60abd1', 'ld2450', 'ld2410c', 'ld2410b', 'ld2420', 'ld2452', 'ld2453', 'ld2454', 'ld2411s', 'rd03e'])
        elif 'ld2411s' in self.target_ids:
            self.assertEqual(self.target_ids, ['r60abd1', 'ld2450', 'ld2410c', 'ld2410b', 'ld2420', 'ld2452', 'ld2453', 'ld2454', 'ld2411s'])
        elif 'ld2453' in self.target_ids:
            self.assertEqual(self.target_ids, ['r60abd1', 'ld2450', 'ld2410c', 'ld2410b', 'ld2420', 'ld2452', 'ld2453', 'ld2454'])

        self.manifests = {}
        self.artifacts = self._write_build_set(self.version, factory_fn=initial_factory_bytes, ota_fn=initial_ota_bytes)

    def _build_dir(self, model_id):
        return self.root / 'build' / f'{model_id}-ESP32-C3'

    def _write_build_set(self, version, *, factory_fn, ota_fn=None):
        written = {}
        for model_id in self.target_ids:
            build_dir = self._build_dir(model_id)
            build_dir.mkdir(parents=True, exist_ok=True)
            factory_bytes = factory_fn(model_id)
            ota_bytes = ota_fn(model_id) if ota_fn is not None else self.artifacts[model_id]['ota']
            manifest = {
                'name': PROJECT_NAMES.get(model_id, f'mmwave.{model_id}'),
                'version': version,
                'builds': [{
                    'chipFamily': 'ESP32-C3',
                    'parts': [{'path': 'factory.bin', 'offset': 0}],
                    'ota': {'path': 'ota.bin', 'md5': r.firmware.hashlib.md5(ota_bytes).hexdigest()},
                }],
            }
            self.manifests[model_id] = manifest
            r.write(build_dir / 'manifest.json', manifest)
            (build_dir / 'factory.bin').write_bytes(factory_bytes)
            (build_dir / 'ota.bin').write_bytes(ota_bytes)
            written[model_id] = {'factory': factory_bytes, 'ota': ota_bytes}
        return written

    def package(self, dest=None, version=None, commit='a' * 40, esphome='2026.9.0'):
        target_dest = dest or (self.root / 'alpha')
        r.firmware.package(self.root / 'build', target_dest, version or self.version, commit, esphome)
        return target_dest

    def test_assemble_empty_history_drops_legacy_index_without_contacting_pages(self):
        output = self.root / 'site'
        output.mkdir()
        r.write(output / 'models.json', [{'id': 'old', 'manifest': 'old/manifest.json'}])
        with patch.object(r, 'gh', return_value='[]') as gh, patch('urllib.request.urlopen', side_effect=AssertionError('Pages must not be requested')):
            r.assemble('owner/repo', output)
        gh.assert_called_once_with('api', 'repos/owner/repo/releases?per_page=100&page=1')
        self.assertEqual(r.read(output / 'releases.json')['releases'], [])
        self.assertEqual(r.read(output / 'models.json'), [])

    def test_assemble_release_api_errors_still_fail(self):
        with patch.object(r, 'gh', side_effect=RuntimeError('GitHub API unavailable')):
            with self.assertRaisesRegex(RuntimeError, 'GitHub API unavailable'):
                r.assemble('owner/repo', self.root / 'site')

    def test_pages_workflow_has_no_previous_site_argument(self):
        workflow = (ROOT / '.github/workflows/publish-pages.yml').read_text(encoding='utf-8')
        self.assertIn('scripts/assemble.py zomco/mmwave-component static/dist', workflow)
        self.assertNotIn('github.io', workflow)
        self.assertNotIn('preserve existing OTA', workflow)

    def test_assemble_local_releases_alpha_only_and_beta_promotion(self):
        alpha = self.package()
        site_alpha = self.root / 'site_alpha'
        r.assemble('none', site_alpha, local_releases=alpha)
        # Alpha-only: releases has 1 release, models.json is empty, no stable OTA alias
        releases_data = r.read(site_alpha / 'releases.json')
        self.assertEqual(len(releases_data['releases']), 1)
        self.assertEqual(releases_data['releases'][0]['channel'], 'alpha')
        self.assertEqual([item['radarId'] for item in releases_data['releases'][0]['firmware']], self.target_ids)
        self.assertEqual(r.read(site_alpha / 'models.json'), [])
        for model_id in self.target_ids:
            folder = f'{model_id}-ESP32-C3'
            self.assertFalse((site_alpha / folder).exists())
            self.assertTrue((site_alpha / 'firmware' / self.version / folder / 'manifest.json').exists())

        # Promote to Beta
        beta = self.root / 'beta'
        r.firmware.promote(alpha, beta, 'v1.0.0-beta.1', 'hardware passed')
        local_dir = self.root / 'local_releases'
        local_dir.mkdir()
        r.shutil.copytree(alpha, local_dir / 'alpha')
        r.shutil.copytree(beta, local_dir / 'beta')

        site_all = self.root / 'site_all'
        r.assemble('none', site_all, local_releases=local_dir)
        releases_all = r.read(site_all / 'releases.json')
        self.assertEqual(len(releases_all['releases']), 2)
        # Beta is first because it sorts by channel/version
        self.assertEqual(releases_all['releases'][0]['channel'], 'beta')
        self.assertEqual(releases_all['releases'][1]['channel'], 'alpha')
        # Beta generates stable OTA alias and models.json
        models = r.read(site_all / 'models.json')
        self.assertEqual(
            models,
            [{'id': f'{model_id}-ESP32-C3', 'manifest': f'{model_id}-ESP32-C3/manifest.json'} for model_id in sorted(self.target_ids)],
        )
        for model_id in self.target_ids:
            folder = f'{model_id}-ESP32-C3'
            self.assertEqual((site_all / folder / 'factory.bin').read_bytes(), self.artifacts[model_id]['factory'])
            self.assertEqual((site_all / folder / 'ota.bin').read_bytes(), self.artifacts[model_id]['ota'])
            self.assertEqual(r.read(site_all / folder / 'manifest.json')['version'], self.version)

    def test_history_keeps_versions_and_only_latest_beta_updates_ota(self):
        alpha = self.package()
        beta1, beta2 = self.root / 'beta1', self.root / 'beta2'
        r.firmware.promote(alpha, beta1, 'v1.0.0-beta.1', 'hardware passed')

        second_artifacts = self._write_build_set(
            'v1.0.0-alpha.2',
            factory_fn=lambda m: b'tested-second-factory' if m == 'r60abd1' else f'{m}-second-factory'.encode('ascii'),
            ota_fn=lambda m: f'{m}-second-ota'.encode('ascii'),
        )
        second = self.package(self.root / 'second', 'v1.0.0-alpha.2', 'b' * 40)
        r.firmware.promote(second, beta2, 'v1.0.0-beta.2', 'second hardware passed')

        third_artifacts = self._write_build_set(
            'v1.0.0-alpha.3',
            factory_fn=lambda m: b'UNTESTED-third-factory' if m == 'r60abd1' else f'UNTESTED-third-{m}'.encode('ascii'),
            ota_fn=lambda m: f'UNTESTED-third-{m}-ota'.encode('ascii'),
        )
        third = self.package(self.root / 'third', 'v1.0.0-alpha.3', 'c' * 40)

        bundles = {r.read(d / 'release.json')['version']: d for d in (beta1, beta2, third)}
        history = [{'tag_name': tag, 'draft': False, 'published_at': f'2026-10-{10 + i:02d}T10:00:00Z',
                    'assets': [{'name': n} for n in ('release.json', 'firmware-bundle.zip')]}
                   for i, tag in enumerate(bundles)]
        def download(repo, tag, dest):
            r.shutil.copytree(bundles[tag], dest)
            return r.validate_bundle(r.read(dest / 'release.json'), dest / 'firmware-bundle.zip')
        output = self.root / 'site'
        with patch.object(r, 'gh', return_value=json.dumps(history)), patch.object(r, 'download_release', side_effect=download):
            r.assemble('owner/repo', output)
        self.assertEqual(len(r.read(output / 'releases.json')['releases']), 3)
        self.assertEqual(
            r.read(output / 'models.json'),
            [{'id': f'{model_id}-ESP32-C3', 'manifest': f'{model_id}-ESP32-C3/manifest.json'} for model_id in sorted(self.target_ids)],
        )
        for model_id in self.target_ids:
            folder = f'{model_id}-ESP32-C3'
            self.assertEqual((output / folder / 'factory.bin').read_bytes(), second_artifacts[model_id]['factory'])
            self.assertEqual((output / folder / 'ota.bin').read_bytes(), second_artifacts[model_id]['ota'])
            self.assertEqual(r.read(output / folder / 'manifest.json')['version'], 'v1.0.0-alpha.2')
            self.assertEqual((output / 'firmware/v1.0.0-alpha.3' / folder / 'factory.bin').read_bytes(), third_artifacts[model_id]['factory'])
            self.assertTrue((output / 'firmware/v1.0.0-beta.1' / folder / 'manifest.json').exists())

    def test_missing_target_from_four_model_package_is_rejected(self):
        partial = self.root / 'partial-build'
        for model_id in ('r60abd1', 'ld2450', 'ld2410c', 'ld2410b'):
            r.shutil.copytree(self._build_dir(model_id), partial / f'{model_id}-ESP32-C3')
        with self.assertRaisesRegex(ValueError, 'Expected one manifest'):
            r.firmware.package(partial, self.root / 'partial-out', self.version, 'a' * 40, '2026.9.1')

    def test_proposed_catalog_package_and_missing_or_tampered_ld2454_failure(self):
        self._write_build_set('v0.1.0-alpha.9', factory_fn=lambda m: f'{m}-alpha9-factory'.encode('ascii'), ota_fn=lambda m: f'{m}-alpha9-ota'.encode('ascii'))
        missing = self.root / 'missing-ld2454'
        for model_id in [m for m in self.target_ids if m != 'ld2454']:
            r.shutil.copytree(self._build_dir(model_id), missing / f'{model_id}-ESP32-C3')
        with self.assertRaisesRegex(ValueError, 'Expected one manifest'):
            r.firmware.package(missing, self.root / 'missing-ld2454-out', 'v0.1.0-alpha.9', 'd' * 40, '2026.9.1')

        alpha9 = self.package(self.root / 'alpha9', 'v0.1.0-alpha.9', 'd' * 40, '2026.9.1')
        meta9 = r.read(alpha9 / 'release.json')
        self.assertEqual([fw['radarId'] for fw in meta9['firmware']], self.target_ids)
        self.assertEqual(len(meta9['files']), 3 * len(self.target_ids))

        tampered = self.root / 'tampered-alpha9'
        r.shutil.copytree(alpha9, tampered)
        with zipfile.ZipFile(tampered / 'firmware-bundle.zip', 'r') as zin, zipfile.ZipFile(tampered / 'bad.zip', 'w') as zout:
            for item in zin.infolist():
                data = b'tampered-ld2454' if item.filename == 'ld2454-ESP32-C3/factory.bin' else zin.read(item.filename)
                zout.writestr(item, data)
        (tampered / 'bad.zip').replace(tampered / 'firmware-bundle.zip')
        site_bad = self.root / 'site-bad'
        with self.assertRaisesRegex(ValueError, 'checksum'):
            r.assemble('none', site_bad, local_releases=tampered)

    def test_nine_model_package_covers_ld2411s_and_rejects_missing_or_tampered_ld2411s(self):
        """LD2411S stays packaged. The current catalog adds RD-03E and LD2412 as the tenth and eleventh targets."""
        if 'ld2411s' not in self.target_ids:
            self.skipTest('LD2411S is not a catalog target in this dependency')
        version = 'v0.1.0-alpha.11'
        self._write_build_set(version, factory_fn=lambda m: f'{m}-alpha11-factory'.encode('ascii'), ota_fn=lambda m: f'{m}-alpha11-ota'.encode('ascii'))

        missing = self.root / 'missing-ld2411s'
        for model_id in [m for m in self.target_ids if m != 'ld2411s']:
            r.shutil.copytree(self._build_dir(model_id), missing / f'{model_id}-ESP32-C3')
        with self.assertRaisesRegex(ValueError, 'Expected one manifest'):
            r.firmware.package(missing, self.root / 'missing-ld2411s-out', version, 'f' * 40, '2026.9.1')

        packed = self.package(self.root / 'alpha11', version, 'f' * 40, '2026.9.1')
        meta = r.read(packed / 'release.json')
        self.assertEqual([fw['radarId'] for fw in meta['firmware']], self.target_ids)
        self.assertEqual(len(self.target_ids), 11 if 'ld2412' in self.target_ids else (10 if 'rd03e' in self.target_ids else 9))
        self.assertEqual(len(meta['files']), 3 * len(self.target_ids))
        self.assertIn('ld2411s', [fw['radarId'] for fw in meta['firmware']])
        if 'rd03e' in self.target_ids:
            self.assertIn('rd03e', [fw['radarId'] for fw in meta['firmware']])
            for name in ('factory.bin', 'ota.bin', 'manifest.json'):
                self.assertIn(f'rd03e-ESP32-C3/{name}', meta['files'])
        if 'ld2412' in self.target_ids:
            self.assertIn('ld2412', [fw['radarId'] for fw in meta['firmware']])
            for name in ('factory.bin', 'ota.bin', 'manifest.json'):
                self.assertIn(f'ld2412-ESP32-C3/{name}', meta['files'])
        for name in ('factory.bin', 'ota.bin', 'manifest.json'):
            self.assertIn(f'ld2411s-ESP32-C3/{name}', meta['files'])

        tampered = self.root / 'tampered-ld2411s'
        r.shutil.copytree(packed, tampered)
        with zipfile.ZipFile(tampered / 'firmware-bundle.zip', 'r') as zin, zipfile.ZipFile(tampered / 'bad.zip', 'w') as zout:
            for item in zin.infolist():
                data = b'tampered-ld2411s' if item.filename == 'ld2411s-ESP32-C3/factory.bin' else zin.read(item.filename)
                zout.writestr(item, data)
        (tampered / 'bad.zip').replace(tampered / 'firmware-bundle.zip')
        with self.assertRaisesRegex(ValueError, 'checksum'):
            r.assemble('none', self.root / 'site-bad-ld2411s', local_releases=tampered)

        tampered_ota = self.root / 'tampered-ld2411s-ota'
        r.shutil.copytree(packed, tampered_ota)
        with zipfile.ZipFile(tampered_ota / 'firmware-bundle.zip', 'r') as zin, zipfile.ZipFile(tampered_ota / 'bad.zip', 'w') as zout:
            for item in zin.infolist():
                data = b'tampered-ld2411s-ota' if item.filename == 'ld2411s-ESP32-C3/ota.bin' else zin.read(item.filename)
                zout.writestr(item, data)
        (tampered_ota / 'bad.zip').replace(tampered_ota / 'firmware-bundle.zip')
        with self.assertRaisesRegex(ValueError, 'checksum'):
            r.assemble('none', self.root / 'site-bad-ld2411s-ota', local_releases=tampered_ota)


    def test_missing_or_tampered_ld2453_is_rejected(self):
        self._write_build_set('v0.0.0-alpha.0', factory_fn=lambda m: f'{m}-drill-factory'.encode('ascii'), ota_fn=lambda m: f'{m}-drill-ota'.encode('ascii'))
        missing = self.root / 'missing-ld2453'
        for model_id in [m for m in self.target_ids if m != 'ld2453']:
            r.shutil.copytree(self._build_dir(model_id), missing / f'{model_id}-ESP32-C3')
        with self.assertRaisesRegex(ValueError, 'Expected one manifest'):
            r.firmware.package(missing, self.root / 'missing-ld2453-out', 'v0.0.0-alpha.0', 'e' * 40, '2026.9.1')

        packed = self.package(self.root / 'drill-ld2453', 'v0.0.0-alpha.0', 'e' * 40, '2026.9.1')
        meta = r.read(packed / 'release.json')
        self.assertEqual([fw['radarId'] for fw in meta['firmware']], self.target_ids)
        self.assertEqual(len(meta['files']), 3 * len(self.target_ids))
        tampered = self.root / 'tampered-ld2453'
        r.shutil.copytree(packed, tampered)
        with zipfile.ZipFile(tampered / 'firmware-bundle.zip', 'r') as zin, zipfile.ZipFile(tampered / 'bad.zip', 'w') as zout:
            for item in zin.infolist():
                data = b'tampered-ld2453' if item.filename == 'ld2453-ESP32-C3/factory.bin' else zin.read(item.filename)
                zout.writestr(item, data)
        (tampered / 'bad.zip').replace(tampered / 'firmware-bundle.zip')
        with self.assertRaisesRegex(ValueError, 'checksum'):
            r.assemble('none', self.root / 'site-bad-ld2453', local_releases=tampered)

    def test_older_three_four_five_and_six_model_releases_remain_preserved_without_beta_alias(self):
        def make_legacy_bundle(folder_dir, ver, ids, published_at):
            folder_dir.mkdir(parents=True)
            files_map = {}
            fw_list = []
            with zipfile.ZipFile(folder_dir / 'firmware-bundle.zip', 'w') as zf:
                for model_id in ids:
                    folder = f'{model_id}-ESP32-C3'
                    factory_bytes = f'{model_id}-{ver}-factory'.encode('ascii')
                    ota_bytes = f'{model_id}-{ver}-ota'.encode('ascii')
                    manifest_bytes = json.dumps({
                        'name': PROJECT_NAMES[model_id],
                        'version': ver,
                        'builds': [{
                            'chipFamily': 'ESP32-C3',
                            'parts': [{'path': 'factory.bin', 'offset': 0, 'sha256': r.firmware.sha(factory_bytes)}],
                            'ota': {'path': 'ota.bin', 'md5': r.firmware.hashlib.md5(ota_bytes).hexdigest(), 'sha256': r.firmware.sha(ota_bytes)},
                        }],
                    }, separators=(',', ':')).encode('utf-8')
                    for name, raw in (('manifest.json', manifest_bytes), ('factory.bin', factory_bytes), ('ota.bin', ota_bytes)):
                        arc = f'{folder}/{name}'
                        zf.writestr(arc, raw)
                        files_map[arc] = r.firmware.sha(raw)
                    fw_list.append({
                        'radarId': model_id,
                        'chipFamily': 'ESP32-C3',
                        'boardIds': ['esp32-c3-supermini'],
                        'manifest': f'firmware/{ver}/{folder}/manifest.json',
                        'manifestSha256': files_map[f'{folder}/manifest.json'],
                    })
            meta = r.firmware.metadata(ver, 'b' * 40, '2026.9.1')
            meta['publishedAt'] = published_at
            meta['bundleSha256'] = r.firmware.sha((folder_dir / 'firmware-bundle.zip').read_bytes())
            meta['files'] = files_map
            meta['firmware'] = fw_list
            r.write(folder_dir / 'release.json', meta)
            return folder_dir

        alpha5 = make_legacy_bundle(self.root / 'legacy-alpha5', 'v0.1.0-alpha.5', ('r60abd1', 'ld2450', 'ld2410c'), '2026-11-30T10:00:00Z')
        alpha6 = make_legacy_bundle(self.root / 'legacy-alpha6', 'v0.1.0-alpha.6', ('r60abd1', 'ld2450', 'ld2410c', 'ld2410b'), '2026-12-01T10:00:00Z')
        alpha7 = make_legacy_bundle(self.root / 'legacy-alpha7', 'v0.1.0-alpha.7', ('r60abd1', 'ld2450', 'ld2410c', 'ld2410b', 'ld2420'), '2026-12-01T17:00:00Z')
        alpha8 = make_legacy_bundle(self.root / 'legacy-alpha8', 'v0.1.0-alpha.8', ('r60abd1', 'ld2450', 'ld2410c', 'ld2410b', 'ld2420', 'ld2452'), '2026-12-02T00:00:00Z')

        # Published v0.1.0-alpha.9 history stays seven models. The proposed
        # eight-model catalog is covered by the package test above, not by
        # rewriting this historical fixture.
        alpha9 = make_legacy_bundle(self.root / 'current-alpha9', 'v0.1.0-alpha.9', ('r60abd1', 'ld2450', 'ld2410c', 'ld2410b', 'ld2420', 'ld2452', 'ld2454'), '2026-12-02T12:00:00Z')

        bundles = {'v0.1.0-alpha.5': alpha5, 'v0.1.0-alpha.6': alpha6, 'v0.1.0-alpha.7': alpha7, 'v0.1.0-alpha.8': alpha8, 'v0.1.0-alpha.9': alpha9}
        history = [
            {'tag_name': 'v0.1.0-alpha.5', 'draft': False, 'published_at': '2026-11-30T10:00:00Z', 'assets': [{'name': 'release.json'}, {'name': 'firmware-bundle.zip'}]},
            {'tag_name': 'v0.1.0-alpha.6', 'draft': False, 'published_at': '2026-12-01T10:00:00Z', 'assets': [{'name': 'release.json'}, {'name': 'firmware-bundle.zip'}]},
            {'tag_name': 'v0.1.0-alpha.7', 'draft': False, 'published_at': '2026-12-01T17:00:00Z', 'assets': [{'name': 'release.json'}, {'name': 'firmware-bundle.zip'}]},
            {'tag_name': 'v0.1.0-alpha.8', 'draft': False, 'published_at': '2026-12-02T00:00:00Z', 'assets': [{'name': 'release.json'}, {'name': 'firmware-bundle.zip'}]},
            {'tag_name': 'v0.1.0-alpha.9', 'draft': False, 'published_at': '2026-12-02T12:00:00Z', 'assets': [{'name': 'release.json'}, {'name': 'firmware-bundle.zip'}]},
        ]

        def download(repo, tag, dest):
            r.shutil.copytree(bundles[tag], dest)
            return r.validate_bundle(r.read(dest / 'release.json'), dest / 'firmware-bundle.zip')

        output = self.root / 'site-alpha-history'
        with patch.object(r, 'gh', return_value=json.dumps(history)), patch.object(r, 'download_release', side_effect=download):
            r.assemble('owner/repo', output)

        releases_doc = r.read(output / 'releases.json')['releases']
        self.assertEqual([item['version'] for item in releases_doc], ['v0.1.0-alpha.9', 'v0.1.0-alpha.8', 'v0.1.0-alpha.7', 'v0.1.0-alpha.6', 'v0.1.0-alpha.5'])
        self.assertEqual([fw['radarId'] for fw in releases_doc[0]['firmware']], ['r60abd1', 'ld2450', 'ld2410c', 'ld2410b', 'ld2420', 'ld2452', 'ld2454'])
        self.assertEqual([fw['radarId'] for fw in releases_doc[1]['firmware']], ['r60abd1', 'ld2450', 'ld2410c', 'ld2410b', 'ld2420', 'ld2452'])
        self.assertEqual([fw['radarId'] for fw in releases_doc[2]['firmware']], ['r60abd1', 'ld2450', 'ld2410c', 'ld2410b', 'ld2420'])
        self.assertEqual([fw['radarId'] for fw in releases_doc[3]['firmware']], ['r60abd1', 'ld2450', 'ld2410c', 'ld2410b'])
        self.assertEqual([fw['radarId'] for fw in releases_doc[4]['firmware']], ['r60abd1', 'ld2450', 'ld2410c'])
        self.assertEqual(r.read(output / 'models.json'), [])
        for model_id in ('r60abd1', 'ld2450', 'ld2410c', 'ld2410b', 'ld2420', 'ld2452', 'ld2454'):
            self.assertFalse((output / f'{model_id}-ESP32-C3').exists())
        self.assertTrue((output / 'firmware' / 'v0.1.0-alpha.5' / 'ld2410c-ESP32-C3/manifest.json').exists())
        self.assertTrue((output / 'firmware' / 'v0.1.0-alpha.6' / 'ld2410b-ESP32-C3/manifest.json').exists())
        self.assertTrue((output / 'firmware' / 'v0.1.0-alpha.7' / 'ld2420-ESP32-C3/manifest.json').exists())
        self.assertTrue((output / 'firmware' / 'v0.1.0-alpha.8' / 'ld2452-ESP32-C3/manifest.json').exists())
        self.assertTrue((output / 'firmware' / 'v0.1.0-alpha.9' / 'ld2454-ESP32-C3/manifest.json').exists())
