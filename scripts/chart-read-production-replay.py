"""Replay a hash-pinned operating result without publishing or changing source/holdings."""
from __future__ import annotations
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'collectors' / 'drive_history_v7'))
from history import Drive, atomic, require, sha

ROOT = Path('chart-read-audit-work')


def prepare():
    pin = json.loads(Path('.github/operations/chart-read-regression.json').read_text())
    drive = Drive()
    archive = drive.download(pin['resultFileId'])
    require(sha(archive) == pin['sha256'], 'Operating result archive hash mismatch')
    with zipfile.ZipFile(io.BytesIO(archive)) as z:
        candidates = [n for n in z.namelist() if n.startswith('prepared/results/') and n.endswith('/screening-bundle.json')]
        require(len(candidates) == 1, 'Expected one operating result')
        require(z.getinfo(candidates[0]).file_size < 40 * 1024**2, 'Operating result exceeds audit limit')
        expected = z.read(candidates[0])
        adapter = json.loads(z.read('adapter-receipt.json'))
        receipt = json.loads(z.read('execution-receipt.json'))
    require(receipt['status'] == 'COMPLETED_PUBLISHED' and receipt['fullChartsPrepared'] is True,
            'Expected a fully verified operating release')
    atomic(ROOT / 'expected.json', expected)
    metadata = json.loads(drive.call('files/' + pin['resultFileId'], query={'fields': 'parents'}))
    require(len(metadata.get('parents', [])) == 1, 'Expected one private result folder')
    folder = metadata['parents'][0]
    atomic(ROOT / 'folder.json', json.dumps({'folder': folder}).encode())
    # The existing transport verifies baseline, original manifest, every member and source order.
    subprocess.run([sys.executable, 'scripts/drive-history-transfer.py', 'prepare',
                    '--directory', str(ROOT / 'replay'), '--result-folder', folder,
                    '--manifest-id', adapter['originalManifestFileId'],
                    '--manifest-sha', adapter['originalManifestSha256']], check=True)


def compare():
    expected = json.loads((ROOT / 'expected.json').read_text())['result']
    candidates = list((ROOT / 'replay/prepared/results').rglob('screening-bundle.json'))
    require(len(candidates) == 1, 'Expected one replay result')
    actual = json.loads(candidates[0].read_text())['result']
    # Only the execution timestamp is non-deterministic. Every score, null, entry and exit stays compared.
    expected['calculatedAt'] = ''
    actual['calculatedAt'] = ''
    changed = []
    before = {r['instrument']['symbol']: r for r in expected['rows']}
    after = {r['instrument']['symbol']: r for r in actual['rows']}
    for symbol in sorted(before.keys() | after.keys()):
        if before.get(symbol) != after.get(symbol):
            changed.append(symbol)
    report = {
        'version': 'chart-read-production-regression-v1',
        'status': 'VERIFIED' if expected == actual else 'MISMATCH',
        'asOfDate': expected['asOfDate'], 'expectedRows': len(before), 'actualRows': len(after),
        'changedRows': len(changed), 'analysisEqual': expected == actual,
        'publishDashboard': False,
        'expectedDigest': hashlib.sha256(json.dumps(expected, sort_keys=True).encode()).hexdigest(),
        'actualDigest': hashlib.sha256(json.dumps(actual, sort_keys=True).encode()).hexdigest(),
    }
    atomic(ROOT / 'chart-read-regression.json', json.dumps(report, indent=2).encode())
    # Persist receipts/results in the existing private market result folder, including failures.
    files = {'chart-read-regression.json': (ROOT / 'chart-read-regression.json').read_bytes()}
    for p in (ROOT / 'replay').rglob('*.json'):
        if p.name in ('execution-receipt.json', 'validation-receipt.json', 'screening-bundle.json', 'screening-summary.json'):
            files[str(p.relative_to(ROOT))] = p.read_bytes()
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', zipfile.ZIP_DEFLATED) as z:
        for name, content in sorted(files.items()):
            z.writestr(name, content)
    folder = json.loads((ROOT / 'folder.json').read_text())['folder']
    saved = Drive().upload(folder, 'chart-read-regression-' + os.environ.get('GITHUB_RUN_ID', 'local') + '.zip', buffer.getvalue())
    print(json.dumps({**report, 'resultFileId': saved['id'], 'driveReadbackVerified': True}))
    require(report['analysisEqual'], 'Operating screening replay differs; inspect private audit evidence')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['prepare', 'compare'])
    args = parser.parse_args()
    prepare() if args.action == 'prepare' else compare()
