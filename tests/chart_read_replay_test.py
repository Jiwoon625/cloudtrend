import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

spec = importlib.util.spec_from_file_location('chart_replay', Path(__file__).resolve().parents[1] / 'scripts/chart-read-production-replay.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ReplayTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.previous = Path.cwd()
        os.chdir(self.temp.name)
        self.root = Path('chart-read-audit-work')
        self.analysis = {'asOfDate': '2026-11-30', 'calculatedAt': 'original', 'rows': [
            {'instrument': {'symbol': 'TEST'}, 'score': None, 'entry': False, 'exit': None}]}

    def tearDown(self):
        os.chdir(self.previous)
        self.temp.cleanup()

    def test_prepare_pins_bytes_and_never_requests_publication(self):
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, 'w') as z:
            z.writestr('prepared/results/run/screening-bundle.json', json.dumps({'result': self.analysis}))
            z.writestr('adapter-receipt.json', json.dumps({'originalManifestFileId': 'manifest-id', 'originalManifestSha256': 'hash'}))
            z.writestr('execution-receipt.json', json.dumps({'status': 'COMPLETED_PUBLISHED', 'fullChartsPrepared': True}))
        raw = archive.getvalue()
        config = Path('.github/operations/chart-read-regression.json')
        config.parent.mkdir(parents=True)
        config.write_text(json.dumps({'resultFileId': 'result-id', 'sha256': hashlib.sha256(raw).hexdigest()}))
        with patch.object(module, 'Drive') as drive, patch.object(module.subprocess, 'run') as run:
            drive.return_value.download.return_value = raw
            drive.return_value.call.return_value = b'{"parents":["existing-private-folder"]}'
            module.prepare()
            args = run.call_args.args[0]
            self.assertNotIn('--publish', args)
            self.assertIn('--directory', args)
            self.assertIn('manifest-id', args)
            config.write_text(json.dumps({'resultFileId': 'result-id', 'sha256': 'incorrect'}))
            run.reset_mock()
            with self.assertRaisesRegex(ValueError, 'hash mismatch'):
                module.prepare()
            run.assert_not_called()

    def test_latest_selection_freezes_current_file_instead_of_an_old_session(self):
        self.test_prepare_pins_bytes_and_never_requests_publication()
        config = Path('.github/operations/chart-read-regression.json')
        pin = json.loads(config.read_text())
        pin['latestInSameFolder'] = True
        config.write_text(json.dumps(pin))
        # Use the already validated fixture archive but a newer provider-selected file ID.
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, 'w') as z:
            z.writestr('prepared/results/run/screening-bundle.json', json.dumps({'result': self.analysis}))
            z.writestr('adapter-receipt.json', json.dumps({'originalManifestFileId': 'new-manifest-id', 'originalManifestSha256': 'new-hash'}))
            z.writestr('execution-receipt.json', json.dumps({'status': 'COMPLETED_PUBLISHED', 'fullChartsPrepared': True}))
        raw = archive.getvalue()
        with patch.object(module, 'Drive') as drive, patch.object(module.subprocess, 'run') as run:
            drive.return_value.download.return_value = raw
            drive.return_value.call.side_effect = [b'{"parents":["existing-private-folder"]}', json.dumps({'files': [{'id': 'new-result-id', 'name': 'drive-history-result-new.zip', 'md5Checksum': hashlib.md5(raw).hexdigest()}]}).encode()]
            module.prepare()
            drive.return_value.download.assert_called_once_with('new-result-id')
            self.assertIn('new-manifest-id', run.call_args.args[0])
            self.assertEqual(json.loads((self.root / 'pin.json').read_text())['resultFileId'], 'new-result-id')

    def compare(self, changed=False):
        self.root.mkdir(parents=True)
        (self.root / 'expected.json').write_text(json.dumps({'result': self.analysis}))
        actual = json.loads(json.dumps(self.analysis))
        actual['calculatedAt'] = 'new timestamp'
        if changed:
            actual['rows'][0]['entry'] = True
        results = self.root / 'replay/prepared/results/run'
        results.mkdir(parents=True)
        (results / 'screening-bundle.json').write_text(json.dumps({'result': actual}))
        (self.root / 'folder.json').write_text('{"folder":"existing-private-folder"}')
        with patch.object(module, 'Drive') as drive:
            drive.return_value.upload.return_value = {'id': 'saved-audit'}
            if changed:
                with self.assertRaisesRegex(ValueError, 'differs'):
                    module.compare()
            else:
                module.compare()
            self.assertEqual(drive.return_value.upload.call_args.args[0], 'existing-private-folder')
        return json.loads((self.root / 'chart-read-regression.json').read_text())

    def test_only_timestamp_can_change(self):
        self.assertTrue(self.compare()['analysisEqual'])

    def test_signal_change_fails_and_still_saves_evidence(self):
        report = self.compare(True)
        self.assertEqual(report['changedRows'], 1)
        self.assertEqual(report['status'], 'MISMATCH')


if __name__ == '__main__':
    unittest.main()
