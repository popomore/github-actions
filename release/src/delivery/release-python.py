"""Read distribution metadata without extracting or executing package code."""
import email.parser
import json
import sys
import tarfile
import zipfile
from packaging.version import Version


def metadata(path):
    if path.endswith('.whl'):
        with zipfile.ZipFile(path) as archive:
            entries = [item for item in archive.infolist() if item.filename.endswith('.dist-info/METADATA')]
            if len(entries) != 1 or entries[0].file_size > 1024 * 1024:
                raise ValueError('Wheel must contain one bounded METADATA file')
            text = archive.read(entries[0]).decode()
    else:
        with tarfile.open(path, 'r:gz') as archive:
            entries = [item for item in archive.getmembers() if item.name.count('/') == 1 and item.name.endswith('/PKG-INFO')]
            if len(entries) != 1 or not entries[0].isfile() or entries[0].size > 1024 * 1024:
                raise ValueError('sdist must contain one bounded PKG-INFO file')
            text = archive.extractfile(entries[0]).read().decode()
    headers = email.parser.Parser().parsestr(text)
    return {'name': headers['Name'], 'version': headers['Version'], 'normalized_version': str(Version(headers['Version']))}


if __name__ == '__main__':
    print(json.dumps({'expected_version': str(Version(sys.argv[1])), 'distributions': [metadata(path) for path in sys.argv[2:]]}))
