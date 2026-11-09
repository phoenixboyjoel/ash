#!/usr/bin/env python3
"""Receive one complete owner-memory snapshot over the existing authenticated SSH pipe.

No network, inference, job execution, history accumulation or credential handling.
The default private directory is fixed; --root exists for isolated offline tests.
"""
import argparse
import contextlib
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
from urllib.parse import urlsplit

MAX_ENVELOPE_BYTES = 12 * 1024 * 1024
MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024
UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
ORGANIZATION_UUID = re.compile(r"^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$")
DATE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$")


class Rejected(Exception):
    def __init__(self, code): self.code = code


def require(condition, code="invalid_snapshot"):
    if not condition: raise Rejected(code)


def exact(value, keys, code="invalid_snapshot"):
    require(type(value) is dict and set(value) == set(keys), code)


def text(value, maximum, minimum=0):
    # Match JavaScript's UTF-16 length rather than Python's code-point length.
    require(type(value) is str and minimum <= len(value.encode('utf-16-le')) // 2 <= maximum and '\0' not in value)


def uuid(value, nullable=False):
    require((nullable and value is None) or (type(value) is str and UUID.fullmatch(value) is not None))


def integer(value, minimum=0):
    require(type(value) is int and minimum <= value <= 9007199254740991)


def timestamp(value):
    require(type(value) is str and DATE.fullmatch(value) is not None)
    try: return dt.datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()
    except (ValueError, OverflowError): raise Rejected('invalid_timestamp')


def source_ref(value):
    exact(value, ['kind', 'id']); require(value['kind'] in ('chat', 'organizer')); uuid(value['id'])


def valid_origin(value):
    require(type(value) is str and len(value) <= 2048, 'invalid_configuration')
    parsed = urlsplit(value)
    require(parsed.scheme == 'https' and parsed.netloc and not parsed.username and not parsed.password
            and not parsed.path and not parsed.query and not parsed.fragment, 'invalid_configuration')


def validate_organization(value, projects):
    def organization_uuid(value, nullable=False):
        require((nullable and value is None) or (type(value) is str and ORGANIZATION_UUID.fullmatch(value) is not None))
    exact(value, ['revision', 'updatedAt', 'folders', 'projects', 'conversations', 'coverage'])
    integer(value['revision'])
    if value['updatedAt'] is not None: timestamp(value['updatedAt'])
    exact(value['coverage'], ['complete', 'folders', 'projects', 'conversations'])
    require(value['coverage']['complete'] is True)
    for field, cap in [('folders', 200), ('projects', 20000), ('conversations', 20000)]:
        require(type(value[field]) is list and len(value[field]) <= cap)
        integer(value['coverage'][field]); require(value['coverage'][field] == len(value[field]))
    folders = {}
    for row in value['folders']:
        exact(row, ['id', 'name', 'parentId', 'position', 'disposition'])
        organization_uuid(row['id']); organization_uuid(row['parentId'], True); integer(row['position']); text(row['name'], 80, 1)
        require(row['name'].strip() and not re.search(r'[\x00-\x1f\x7f]', row['name'])
                and row['disposition'] in ('normal', 'on_hold', 'archived') and row['id'].lower() not in folders)
        folders[row['id'].lower()] = row
    archive_roots = [row for row in value['folders'] if row['disposition'] == 'archived']
    require(len(archive_roots) <= 1 and all(row['parentId'] is None and row['name'] == 'Archive' for row in archive_roots))
    positions = set()
    def placement(row):
        parent = row['parentId'].lower() if row['parentId'] is not None else None
        require(parent is None or parent in folders)
        key = (parent, row['position']); require(key not in positions); positions.add(key)
    for row in value['folders']:
        placement(row); seen = {row['id'].lower()}; parent = row['parentId']
        while parent is not None:
            key = parent.lower(); require(key in folders and key not in seen); seen.add(key)
            require(len(seen) <= 8); parent = folders[key]['parentId']
    available = {row['id'].lower() for row in projects}; seen_projects = set()
    for row in value['projects']:
        exact(row, ['projectId', 'parentId', 'position', 'title', 'available'])
        organization_uuid(row['projectId']); organization_uuid(row['parentId'], True); integer(row['position']); text(row['title'], 300, 1)
        key = row['projectId'].lower()
        require(row['title'].strip() and type(row['available']) is bool and key not in seen_projects
                and row['available'] == (key in available)); seen_projects.add(key); placement(row)
    require(available.issubset(seen_projects))
    conversations = set()
    for row in value['conversations']:
        exact(row, ['id', 'title', 'parentId', 'position', 'source', 'available', 'updatedAt'])
        require(type(row['id']) is str and re.fullmatch('[0-9a-f]{64}', row['id']) is not None and row['id'] not in conversations)
        organization_uuid(row['parentId']); integer(row['position']); text(row['title'], 300, 1)
        require(row['title'].strip() and type(row['available']) is bool and row['source'] in ('codex', 'chatgpt', 'ash', 'unknown'))
        if row['updatedAt'] is not None: timestamp(row['updatedAt'])
        conversations.add(row['id']); placement(row)


def validate_snapshot(value, expected_origin):
    exact(value, ['formatVersion', 'sourceOrigin', 'sourceSnapshot', 'projects', 'entries', 'discussions', 'coverage']
          + (['organization'] if type(value) is dict and 'organization' in value else []))
    require(value['formatVersion'] == 1 and type(value['formatVersion']) is int)
    require(value['sourceOrigin'] == expected_origin, 'source_mismatch')
    exact(value['sourceSnapshot'], ['generatedAt', 'fetchedAt'])
    timestamp(value['sourceSnapshot']['generatedAt']); timestamp(value['sourceSnapshot']['fetchedAt'])
    exact(value['coverage'], ['complete', 'projects', 'entries', 'discussions'])
    require(value['coverage']['complete'] is True)
    for field, cap in [('projects', 20000), ('entries', 2000), ('discussions', 5000)]:
        require(type(value[field]) is list and len(value[field]) <= cap)
        integer(value['coverage'][field]); require(value['coverage'][field] == len(value[field]))
    for row in value['projects']:
        exact(row, ['id', 'title', 'status', 'nextAction', 'updatedAt'] + (['catalog'] if type(row) is dict and 'catalog' in row else []))
        uuid(row['id']); text(row['title'], 300, 1); text(row['nextAction'], 2000); timestamp(row['updatedAt'])
        require(row['status'] in ('open', 'waiting', 'done', 'archived', 'someday'))
        if 'catalog' in row:
            catalog = row['catalog']
            exact(catalog, ['needsReview', 'summary', 'sourceUpdatedAt', 'observedAt', 'sourceMissing'])
            require(type(catalog['needsReview']) is bool and type(catalog['sourceMissing']) is bool)
            require(not catalog['needsReview'] or row['status'] == 'someday')
            text(catalog['summary'], 700); timestamp(catalog['observedAt'])
            if catalog['sourceUpdatedAt'] is not None: timestamp(catalog['sourceUpdatedAt'])
    for row in value['entries']:
        exact(row, ['id', 'text', 'projectId', 'revision', 'createdAt', 'updatedAt', 'source', 'isCorrection'])
        uuid(row['id']); uuid(row['projectId'], True); integer(row['revision'], 1); text(row['text'], 2000, 1)
        timestamp(row['createdAt']); timestamp(row['updatedAt']); require(type(row['isCorrection']) is bool)
        if row['source'] is not None: source_ref(row['source'])
        require(not row['isCorrection'] or row['source'] is not None)
    for row in value['discussions']:
        exact(row, ['kind', 'id', 'projectId', 'projectTitle', 'userText', 'assistantText', 'createdAt', 'status'])
        uuid(row['id']); uuid(row['projectId'], True); text(row['projectTitle'], 300, 1)
        text(row['userText'], 6000); text(row['assistantText'], 64000); timestamp(row['createdAt'])
        require((row['kind'] == 'chat' and row['status'] == 'completed' and row['projectId'] is not None)
                or (row['kind'] == 'organizer' and row['status'] in ('ready', 'clarification', 'saved', 'dismissed')))
    for field in ['projects', 'entries', 'discussions']:
        identifiers = [(row['kind'], row['id'].lower()) if field == 'discussions' else row['id'].lower() for row in value[field]]
        require(len(set(identifiers)) == len(identifiers))
    if 'organization' in value: validate_organization(value['organization'], value['projects'])
    return value


def read_private(path, maximum):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and not path.is_symlink() and info.st_size <= maximum, 'unsafe_file')
    if os.name != 'nt': require(info.st_uid == os.getuid() and not (info.st_mode & 0o077), 'unsafe_file')
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    with os.fdopen(os.open(path, flags), 'rb') as stream:
        payload = stream.read(maximum + 1)
    require(len(payload) <= maximum, 'too_large')
    return json.loads(payload)


def validate_envelope(value, config):
    exact(value, ['protocolVersion', 'installationId', 'sequence', 'contentHash', 'snapshotJson', 'publishedAt'], 'invalid_envelope')
    require(type(value['protocolVersion']) is int and value['protocolVersion'] == 1, 'invalid_envelope')
    require(value['installationId'] == config['installationId'], 'installation_mismatch'); integer(value['sequence'], 1)
    require(type(value['snapshotJson']) is str, 'invalid_envelope')
    payload = value['snapshotJson'].encode('utf-8'); require(len(payload) <= MAX_SNAPSHOT_BYTES, 'too_large')
    require(type(value['contentHash']) is str and re.fullmatch('[0-9a-f]{64}', value['contentHash']) is not None, 'invalid_envelope')
    require(hashlib.sha256(payload).hexdigest() == value['contentHash'], 'hash_mismatch')
    timestamp(value['publishedAt']); validate_snapshot(json.loads(payload), config['sourceOrigin'])
    return value


@contextlib.contextmanager
def exclusive_lock(root):
    path = root / '.receive.lock'
    descriptor = os.open(path, os.O_RDWR | os.O_CREAT | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    try:
        info = os.fstat(descriptor); require(stat.S_ISREG(info.st_mode), 'unsafe_lock')
        if os.name != 'nt':
            import fcntl
            require(info.st_uid == os.getuid() and not (info.st_mode & 0o077), 'unsafe_lock')
            fcntl.flock(descriptor, fcntl.LOCK_EX)
        else:
            import msvcrt
            if info.st_size == 0: os.write(descriptor, b'0')
            os.lseek(descriptor, 0, os.SEEK_SET); msvcrt.locking(descriptor, msvcrt.LK_LOCK, 1)
        yield
    finally:
        os.close(descriptor)


def receive(root, envelope, now=None):
    root = Path(root).absolute(); info = root.lstat()
    require(stat.S_ISDIR(info.st_mode) and not root.is_symlink() and root.resolve() == root, 'unsafe_directory')
    if os.name != 'nt': require(info.st_uid == os.getuid() and not (info.st_mode & 0o077), 'unsafe_directory')
    config = read_private(root / 'config.json', 8192)
    exact(config, ['protocolVersion', 'installationId', 'sourceOrigin'], 'invalid_configuration')
    require(config['protocolVersion'] == 1, 'invalid_configuration'); uuid(config['installationId']); valid_origin(config['sourceOrigin'])
    validate_envelope(envelope, config)
    with exclusive_lock(root):
        current_path = root / 'current.json'
        current = read_private(current_path, MAX_ENVELOPE_BYTES + 2048) if current_path.exists() or current_path.is_symlink() else None
        if current:
            exact(current, ['envelope', 'receipt'], 'invalid_current'); validate_envelope(current['envelope'], config)
            old = current['envelope']; previous_sequence = old['sequence']
            receipt = current['receipt']; exact(receipt, ['protocolVersion', 'sequence', 'contentHash', 'receivedAt', 'changed'], 'invalid_current')
            require(receipt['protocolVersion'] == 1 and receipt['sequence'] == old['sequence'] and receipt['contentHash'] == old['contentHash']
                    and type(receipt['changed']) is bool, 'invalid_current')
            require(abs(timestamp(receipt['receivedAt']) - timestamp(old['publishedAt'])) <= 300, 'invalid_current')
            require(envelope['sequence'] >= previous_sequence, 'older_sequence')
            if envelope['sequence'] == previous_sequence:
                require(envelope == old, 'sequence_conflict')
                return current['receipt']
            previous_organization = json.loads(old['snapshotJson']).get('organization')
            if previous_organization is not None:
                incoming_organization = json.loads(envelope['snapshotJson']).get('organization')
                require(incoming_organization is not None, 'organization_missing')
                require(incoming_organization['revision'] >= previous_organization['revision'], 'older_organization_revision')
        now = dt.datetime.now(dt.timezone.utc) if now is None else now
        require(abs(now.timestamp() - timestamp(envelope['publishedAt'])) <= 300, 'clock_or_publication_stale')
        receipt = {'protocolVersion': 1, 'sequence': envelope['sequence'], 'contentHash': envelope['contentHash'],
                   'receivedAt': now.isoformat().replace('+00:00', 'Z'),
                   'changed': current is None or current['envelope']['contentHash'] != envelope['contentHash']}
        state = json.dumps({'envelope': envelope, 'receipt': receipt}, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        descriptor, temporary = tempfile.mkstemp(prefix='.incoming-', dir=root)
        try:
            os.chmod(temporary, 0o600)
            with os.fdopen(descriptor, 'wb') as stream:
                stream.write(state); stream.flush(); os.fsync(stream.fileno())
            os.replace(temporary, current_path)
            if os.name != 'nt':
                folder = os.open(root, os.O_RDONLY)
                try: os.fsync(folder)
                finally: os.close(folder)
        finally:
            if os.path.exists(temporary): os.unlink(temporary)
        return receipt


def main():
    parser = argparse.ArgumentParser(description='Receive a complete private ASH memory snapshot.')
    parser.add_argument('--root', type=Path, default=Path.home() / '.ash' / 'shared-memory')
    args = parser.parse_args()
    try:
        raw = sys.stdin.buffer.read(MAX_ENVELOPE_BYTES + 1); require(len(raw) <= MAX_ENVELOPE_BYTES, 'too_large')
        result = receive(args.root, json.loads(raw))
        print(json.dumps(result, separators=(',', ':')))
    except Rejected as error:
        print(json.dumps({'ok': False, 'error': error.code})); return 1
    except Exception:
        print(json.dumps({'ok': False, 'error': 'receive_failed'})); return 1
    return 0


if __name__ == '__main__': sys.exit(main())
