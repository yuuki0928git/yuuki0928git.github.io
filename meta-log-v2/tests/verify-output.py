"""Read only synthetic fixture outputs with Python's independent ZIP implementation."""
from hashlib import sha256
import json
from pathlib import Path
import sys
from zipfile import ZipFile

fixtures = Path(sys.argv[1])
expected = json.loads((fixtures / 'expected.json').read_text())
with ZipFile(fixtures / 'expected-txt-members.zip') as ref, ZipFile(fixtures / 'base.zip') as base:
    for path in sys.argv[2:]:
        with ZipFile(path) as result:
            names = result.namelist()
            assert len(set(names)) == len(names) and result.testzip() is None
            txt = {n for n in names if n.lower().endswith('.txt')}
            retired = {'samplever1.9.txt','fullver1.0.txt'}
            assert set(ref.namelist()) == set(expected['expected_txt_sha256'])
            assert len(txt) == 3 and txt == set(ref.namelist()) - retired
            assert set(base.namelist()) - retired <= set(names)
            for n in set(base.namelist()) - retired:
                assert result.read(n) == base.read(n)
            for n in sorted(txt):
                data = result.read(n)
                digest = sha256(data).hexdigest()
                assert data == ref.read(n) and len(data) == ref.getinfo(n).file_size
                assert digest == expected['expected_txt_sha256'][n]
                if n in expected['old_member_sha256']:
                    assert data == base.read(n) and digest == expected['old_member_sha256'][n]
                print(Path(path).name, n, len(data), digest)
