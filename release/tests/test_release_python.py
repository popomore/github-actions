"""Exercise real PEP 440 normalization on wheel/sdist metadata, without uploads."""
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile

HELPER = Path(__file__).resolve().parents[1] / 'src/delivery/release-python.py'


class DistributionMetadata(unittest.TestCase):
    def test_prerelease_and_automatic_versions_normalize_across_both_archives(self):
        versions = [('1.2.3.dev2', '1.2.3.dev2'), ('1.2.3-rc.1', '1.2.3rc1'),
                    ('1.2.3.dev1793840000+g6ffccba', '1.2.3.dev1793840000+g6ffccba')]
        for requested, encoded in versions:
            with self.subTest(version=requested), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                wheel = root / f'fixture-{encoded}-py3-none-any.whl'
                source = root / f'fixture-{encoded}.tar.gz'
                data = f'Metadata-Version: 2.1\nName: fixture\nVersion: {encoded}\n'.encode()
                with zipfile.ZipFile(wheel, 'w') as archive:
                    archive.writestr(f'fixture-{encoded}.dist-info/METADATA', data)
                with tarfile.open(source, 'w:gz') as archive:
                    entry = tarfile.TarInfo(f'fixture-{encoded}/PKG-INFO')
                    entry.size = len(data)
                    archive.addfile(entry, io.BytesIO(data))
                result = subprocess.run([sys.executable, str(HELPER), requested, str(wheel), str(source)], check=True, capture_output=True, text=True)
                inspected = json.loads(result.stdout)
                self.assertEqual(inspected['expected_version'], encoded)
                self.assertEqual([item['normalized_version'] for item in inspected['distributions']], [encoded, encoded])

    def test_metadata_symlink_cannot_be_read_as_a_regular_sdist_entry(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / 'fixture.tar.gz'
            with tarfile.open(source, 'w:gz') as archive:
                entry = tarfile.TarInfo('fixture/PKG-INFO')
                entry.type = tarfile.SYMTYPE
                entry.linkname = '/etc/passwd'
                archive.addfile(entry)
            result = subprocess.run([sys.executable, str(HELPER), '1.2.3', str(source)], capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('bounded PKG-INFO', result.stderr)


if __name__ == '__main__':
    unittest.main()
