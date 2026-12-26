"""Synthetic tests for the retired desktop Drive grant custody."""
import json
import os
from pathlib import Path
import re
import stat
import sys
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    from drive_store import (
        MAXIMUM, MAX_RETENTION, MAX_TABLET_DRIVE, NAMES, RETENTION, RETENTION_LOCK, TABLET_DRIVE, checked_root, compact, create_private_root, digest,
        exclusive, identity, parse, private_read, require, operate as operate_receipts,
    )
except ModuleNotFoundError:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'host'))
    from drive_store import (
        MAXIMUM, MAX_RETENTION, MAX_TABLET_DRIVE, NAMES, RETENTION, RETENTION_LOCK, TABLET_DRIVE, checked_root, compact, create_private_root, digest,
        exclusive, identity, parse, private_read, require, operate as operate_receipts,
    )

PUBLIC_CLIENT = Path(__file__).with_name('google-drive-client-id')


def credential_read(root, kind):
    raw = private_read(root, kind)
    if kind != 'client' or raw is not None:
        return raw
    try:
        info = PUBLIC_CLIENT.lstat()
    except FileNotFoundError:
        return None
    require(stat.S_ISREG(info.st_mode) and not PUBLIC_CLIENT.is_junction() and 0 < info.st_size <= 256)
    with PUBLIC_CLIENT.open('rb') as stream:
        value = stream.read(257)
    match = re.fullmatch(rb'([A-Za-z0-9_-]{10,180}\.apps\.googleusercontent\.com)(?:\r?\n)?', value)
    require(match is not None)
    return compact({'schema': 1, 'type': 'google-desktop',
                    'clientId': match[1].decode('ascii'), 'clientSecret': None})


def operate(root, request):
    operation = request.get('operation')
    if operation not in ('read-client', 'read-grant', 'save', 'disconnect'):
        return operate_receipts(root, request)
    require(operation in {'read-client', 'read-grant', 'save', 'disconnect'})
    if operation.startswith('read-'):
        require(set(request) == {'operation'})
        raw = credential_read(root, operation[5:])
        return {'value': parse(raw) if raw is not None else None, 'digest': identity(raw)}
    require(set(request) == ({'operation', 'client_digest', 'grant_digest', 'value'} if operation == 'save'
                            else {'operation', 'client_digest', 'grant_digest'}))
    root_identity = checked_root(root)
    if root_identity is None and operation == 'save':
        require(request['grant_digest'] is None and digest(request['client_digest'])
                and identity(credential_read(root, 'client')) == request['client_digest'])
        root_identity = create_private_root(root)
    require(root_identity is not None)
    # Cooperative cross-instance CAS is scoped to this fixed private directory.
    lock_path = root / '.credential-operation.lock'
    stage = root / ('.grant-' + uuid.uuid4().hex)
    lock = exclusive(lock_path)
    try:
        require(identity(credential_read(root, 'client')) == request['client_digest'] and
                identity(private_read(root, 'grant')) == request['grant_digest'])
        if operation == 'disconnect':
            require(checked_root(root) == root_identity)
            if request['grant_digest'] is not None:
                (root / NAMES['grant']).unlink()
            return {'committed': True, 'digest': None}
        raw = (json.dumps(request['value'], ensure_ascii=True, sort_keys=True, separators=(',', ':')) + '\n').encode()
        parse(raw)
        with exclusive(stage) as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        require(checked_root(root) == root_identity and
                identity(credential_read(root, 'client')) == request['client_digest'] and
                identity(private_read(root, 'grant')) == request['grant_digest'])
        # Synchronous non-interleavable host save begins after the final generation guard.
        os.replace(stage, root / NAMES['grant'])
        require(identity(private_read(root, 'grant')) == identity(raw))
        return {'committed': True, 'digest': identity(raw)}
    finally:
        lock.close()
        if stage.exists():
            stage.unlink()
        lock_path.unlink()


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 2)
        request = parse(sys.stdin.buffer.read(MAXIMUM + 1))
        print(json.dumps(operate(Path(sys.argv[1]), request), ensure_ascii=True))
    except Exception:
        # No exception text/path/credential or traceback crosses the child boundary.
        print('{"error":"protected-storage-unavailable"}')
        sys.exit(1)
