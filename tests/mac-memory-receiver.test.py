import copy
import datetime as dt
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
import uuid

MODULE = Path(__file__).resolve().parents[1] / 'scripts' / 'mac-memory' / 'receive.py'
spec = importlib.util.spec_from_file_location('receiver', MODULE)
receiver = importlib.util.module_from_spec(spec); spec.loader.exec_module(receiver)
NOW = dt.datetime(2026, 10, 22, 19, 0, tzinfo=dt.timezone.utc)
STAMP = NOW.isoformat().replace('+00:00', 'Z')


class ReceiverTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='ash-memory-receiver-test-')
        self.root = Path(self.directory.name).resolve(); self.root.chmod(0o700)
        self.config = {'protocolVersion': 1, 'installationId': str(uuid.uuid4()), 'sourceOrigin': 'https://memory.example.test'}
        self.write('config.json', self.config)
        self.snapshot = {'formatVersion': 1, 'sourceOrigin': self.config['sourceOrigin'],
            'sourceSnapshot': {'generatedAt': STAMP, 'fetchedAt': STAMP}, 'projects': [], 'entries': [], 'discussions': [],
            'coverage': {'complete': True, 'projects': 0, 'entries': 0, 'discussions': 0}}

    def tearDown(self): self.directory.cleanup()

    def write(self, name, value):
        target = self.root / name; target.write_text(json.dumps(value), encoding='utf8'); target.chmod(0o600)

    def envelope(self, sequence=1):
        payload = json.dumps(self.snapshot, ensure_ascii=False, separators=(',', ':'))
        return {'protocolVersion': 1, 'installationId': self.config['installationId'], 'sequence': sequence,
            'contentHash': hashlib.sha256(payload.encode('utf8')).hexdigest(), 'snapshotJson': payload, 'publishedAt': STAMP}

    def receive(self, value, now=NOW): return receiver.receive(self.root, value, now)

    def test_exact_replay_keeps_original_receipt_even_when_old(self):
        payload = self.envelope(); first = self.receive(payload)
        self.assertTrue(first['changed'])
        original = (self.root / 'current.json').read_bytes()
        second = self.receive(payload, NOW + dt.timedelta(hours=2))
        self.assertEqual(first, second); self.assertEqual(original, (self.root / 'current.json').read_bytes())

    def test_sequence_conflicts_and_older_snapshots_leave_current_intact(self):
        self.receive(self.envelope(2)); original = (self.root / 'current.json').read_bytes()
        for bad in [self.envelope(1), {**self.envelope(2), 'publishedAt': '2026-10-22T19:00:01Z'}]:
            with self.assertRaises(receiver.Rejected): self.receive(bad)
            self.assertEqual(original, (self.root / 'current.json').read_bytes())

    def test_fresh_same_hash_heartbeat_does_not_claim_content_changed(self):
        first = self.receive(self.envelope(1)); second = self.envelope(2)
        second['publishedAt'] = '2026-10-22T19:04:00Z'
        receipt = self.receive(second, NOW + dt.timedelta(minutes=4))
        self.assertFalse(receipt['changed']); self.assertNotEqual(first['receivedAt'], receipt['receivedAt'])

    def test_hash_installation_origin_and_private_hidden_fields_rejected(self):
        for mutation in [{'installationId': str(uuid.uuid4())}, {'contentHash': '0' * 64}, {'secret': 'not-allowed'}]:
            with self.assertRaises(receiver.Rejected): self.receive({**self.envelope(), **mutation})
        self.snapshot['sourceOrigin'] = 'https://different.example.test'
        with self.assertRaises(receiver.Rejected): self.receive(self.envelope())
        self.assertFalse((self.root / 'current.json').exists())

    def test_coverage_invalid_status_duplicates_and_caps_rejected(self):
        self.snapshot['coverage']['entries'] = 1
        with self.assertRaises(receiver.Rejected): self.receive(self.envelope())
        self.snapshot['coverage']['entries'] = 0
        self.snapshot['projects'] = [{'id': str(uuid.uuid4()), 'title': 'Synthetic', 'status': 'deleted', 'nextAction': '', 'updatedAt': STAMP}]
        self.snapshot['coverage']['projects'] = 1
        with self.assertRaises(receiver.Rejected): self.receive(self.envelope())
        self.snapshot['projects'][0]['status'] = 'open'; self.snapshot['projects'] *= 2; self.snapshot['coverage']['projects'] = 2
        with self.assertRaises(receiver.Rejected): self.receive(self.envelope())

    def test_new_complete_snapshot_removes_forgotten_content_without_history(self):
        self.snapshot['entries'] = [{'id': str(uuid.uuid4()), 'text': 'Synthetic memory to remove', 'projectId': None,
            'revision': 1, 'createdAt': STAMP, 'updatedAt': STAMP, 'source': None, 'isCorrection': False}]
        self.snapshot['coverage']['entries'] = 1; self.receive(self.envelope())
        self.snapshot['entries'] = []; self.snapshot['coverage']['entries'] = 0; self.receive(self.envelope(2))
        self.assertNotIn('Synthetic memory to remove', (self.root / 'current.json').read_text())
        self.assertEqual(set(path.name for path in self.root.iterdir()), {'config.json', 'current.json', '.receive.lock'})

    def test_stale_future_unpublished_and_invalid_receipt_rejected(self):
        with self.assertRaises(receiver.Rejected): self.receive(self.envelope(), NOW + dt.timedelta(minutes=6))
        with self.assertRaises(receiver.Rejected): self.receive(self.envelope(), NOW - dt.timedelta(minutes=6))
        self.receive(self.envelope()); current = json.loads((self.root / 'current.json').read_text())
        current['receipt']['contentHash'] = 'a' * 64; self.write('current.json', current)
        with self.assertRaises(receiver.Rejected): self.receive(self.envelope())

    def test_symlink_current_is_rejected(self):
        self.write('unrelated.json', {'unchanged': True})
        try: (self.root / 'current.json').symlink_to(self.root / 'unrelated.json')
        except OSError: self.skipTest('Symlink creation unavailable on this host')
        with self.assertRaises(receiver.Rejected): self.receive(self.envelope())
        self.assertEqual(json.loads((self.root / 'unrelated.json').read_text()), {'unchanged': True})

    def test_utf16_and_snapshot_size_bounds(self):
        with self.assertRaises(receiver.Rejected): receiver.text('\U0001f4da' * 1001, 2000)
        payload = self.envelope(); payload['snapshotJson'] = 'x' * (receiver.MAX_SNAPSHOT_BYTES + 1)
        with self.assertRaises(receiver.Rejected): self.receive(payload)

    def test_optional_catalog_roundtrip_and_strict_rejection_preserve_current(self):
        project = {'id': str(uuid.uuid4()), 'title': 'Canonical saved name', 'status': 'someday', 'nextAction': '', 'updatedAt': STAMP,
            'catalog': {'needsReview': True, 'summary': 'Historical orbital orchard prototype.', 'sourceUpdatedAt': None,
                'observedAt': STAMP, 'sourceMissing': False}}
        self.snapshot['projects'] = [project]; self.snapshot['coverage']['projects'] = 1
        self.receive(self.envelope()); original = (self.root / 'current.json').read_bytes()
        catalog = copy.deepcopy(project['catalog'])
        for invalid in [None, {**catalog, 'extra': 'hidden'}, {**catalog, 'summary': 'x' * 701},
                {**catalog, 'summary': '\U0001f4da' * 351}, {**catalog, 'summary': 'nul\0'},
                {**catalog, 'needsReview': 1}, {**catalog, 'sourceMissing': 'no'},
                {**catalog, 'observedAt': 'yesterday'}, {**catalog, 'sourceUpdatedAt': '2026-02-30T12:00:00Z'},
                {**catalog, 'sourceUpdatedAt': False}]:
            project['catalog'] = invalid
            with self.assertRaises(receiver.Rejected): self.receive(self.envelope(2))
            self.assertEqual(original, (self.root / 'current.json').read_bytes())
        project['catalog'] = catalog; project['status'] = 'open'
        with self.assertRaises(receiver.Rejected): self.receive(self.envelope(2))
        del project['catalog']; self.receive(self.envelope(2))  # Older project schema remains valid.

    def organization(self):
        folder_id = str(uuid.uuid4())
        return {'revision': 4, 'updatedAt': STAMP,
            'folders': [{'id': folder_id, 'name': 'Later shelf', 'parentId': None, 'position': 0, 'disposition': 'on_hold'}],
            'projects': [], 'conversations': [{'id': 'a' * 64, 'title': 'An associated channel', 'parentId': folder_id,
                'position': 0, 'source': 'codex', 'available': True, 'updatedAt': STAMP}],
            'coverage': {'complete': True, 'folders': 1, 'projects': 0, 'conversations': 1}}

    def test_organization_atomic_replacement_and_legacy_to_known_upgrade(self):
        self.receive(self.envelope())  # Missing organization is supported on legacy first use.
        self.snapshot['organization'] = self.organization(); self.receive(self.envelope(2))
        original = (self.root / 'current.json').read_bytes()
        organization = self.snapshot.pop('organization')
        with self.assertRaises(receiver.Rejected) as missing: self.receive(self.envelope(3))
        self.assertEqual(missing.exception.code, 'organization_missing')
        self.assertEqual(original, (self.root / 'current.json').read_bytes())
        self.snapshot['organization'] = copy.deepcopy(organization); self.snapshot['organization']['revision'] = 3
        with self.assertRaises(receiver.Rejected) as older: self.receive(self.envelope(3))
        self.assertEqual(older.exception.code, 'older_organization_revision')
        self.assertEqual(original, (self.root / 'current.json').read_bytes())
        self.snapshot['organization'] = organization
        self.snapshot['organization']['conversations'][0]['title'] = 'Catalog title legitimately updated'
        self.receive(self.envelope(3))  # Metadata can change at the same layout revision.
        self.snapshot['organization']['revision'] = 5; self.snapshot['organization']['conversations'] = []
        self.snapshot['organization']['coverage']['conversations'] = 0; self.receive(self.envelope(4))
        self.assertNotIn('Catalog title legitimately updated', (self.root / 'current.json').read_text())

    def test_organization_rejects_malformed_identity_graph_coverage_and_availability(self):
        self.snapshot['organization'] = self.organization(); self.receive(self.envelope())
        original = (self.root / 'current.json').read_bytes(); valid = copy.deepcopy(self.snapshot['organization'])
        cases = []
        for field, value in [('revision', True), ('updatedAt', '2026-02-30T00:00:00Z')]:
            bad = copy.deepcopy(valid); bad[field] = value; cases.append(bad)
        for field, value in [('name', 'bad\nname'), ('parentId', valid['folders'][0]['id']), ('disposition', 'done')]:
            bad = copy.deepcopy(valid); bad['folders'][0][field] = value; cases.append(bad)
        for field, value in [('id', 'A' * 64), ('parentId', None), ('position', -1), ('title', ' ')]:
            bad = copy.deepcopy(valid); bad['conversations'][0][field] = value; cases.append(bad)
        bad = copy.deepcopy(valid); bad['coverage']['folders'] = 2; cases.append(bad)
        bad = copy.deepcopy(valid); bad['folders'].append({**bad['folders'][0], 'id': bad['folders'][0]['id'].upper()})
        bad['coverage']['folders'] = 2; cases.append(bad)
        for bad in cases:
            self.snapshot['organization'] = bad
            with self.assertRaises(receiver.Rejected): self.receive(self.envelope(2))
            self.assertEqual(original, (self.root / 'current.json').read_bytes())
        self.snapshot['organization'] = valid
        project = {'id': str(uuid.uuid4()), 'title': 'Source project', 'status': 'open', 'nextAction': '', 'updatedAt': STAMP}
        self.snapshot['projects'] = [project]; self.snapshot['coverage']['projects'] = 1
        with self.assertRaises(receiver.Rejected): self.receive(self.envelope(2))  # Missing available project coverage.
        row = {'projectId': project['id'], 'title': 'Title with\na newline', 'parentId': None, 'position': 1, 'available': True}
        valid['projects'] = [row]; valid['coverage']['projects'] = 1; self.receive(self.envelope(2))
        row['available'] = False
        with self.assertRaises(receiver.Rejected): self.receive(self.envelope(3))
        row['available'] = True; row['position'] = 0
        with self.assertRaises(receiver.Rejected): self.receive(self.envelope(3))  # Collision with the root folder.

    def test_organization_depth_eight_allowed_nine_refused(self):
        chain = []
        for i in range(9):
            chain.append({'id': str(uuid.uuid4()), 'name': 'Level', 'parentId': chain[-1]['id'] if chain else None,
                'position': 0, 'disposition': 'normal'})
        self.snapshot['organization'] = {'revision': 0, 'updatedAt': None, 'folders': chain[:8], 'projects': [], 'conversations': [],
            'coverage': {'complete': True, 'folders': 8, 'projects': 0, 'conversations': 0}}
        self.receive(self.envelope()); original = (self.root / 'current.json').read_bytes()
        self.snapshot['organization']['folders'] = chain; self.snapshot['organization']['coverage']['folders'] = 9
        with self.assertRaises(receiver.Rejected): self.receive(self.envelope(2))
        self.assertEqual(original, (self.root / 'current.json').read_bytes())

    def test_archive_root_contract_and_restoration_preserve_saved_knowledge(self):
        self.snapshot['organization'] = self.organization()
        organization = self.snapshot['organization']; root = organization['folders'][0]
        root['name'] = 'Archive'; root['disposition'] = 'archived'
        child = {'id': str(uuid.uuid4()), 'name': 'Retained channel', 'parentId': root['id'], 'position': 1, 'disposition': 'on_hold'}
        organization['folders'].append(child); organization['coverage']['folders'] = 2
        self.receive(self.envelope()); original = (self.root / 'current.json').read_bytes()
        for bad in ['Other', 'archive', 'Archive ']:
            root['name'] = bad
            with self.assertRaises(receiver.Rejected): self.receive(self.envelope(2))
            self.assertEqual(original, (self.root / 'current.json').read_bytes())
        root['name'] = 'Archive'; root['parentId'] = child['id']
        with self.assertRaises(receiver.Rejected): self.receive(self.envelope(2))
        root['parentId'] = None
        second = {'id': str(uuid.uuid4()), 'name': 'Archive', 'parentId': None, 'position': 2, 'disposition': 'archived'}
        organization['folders'].append(second); organization['coverage']['folders'] = 3
        with self.assertRaises(receiver.Rejected): self.receive(self.envelope(2))
        organization['folders'].pop(); organization['coverage']['folders'] = 2
        child['parentId'] = None; organization['revision'] += 1
        self.receive(self.envelope(2))  # Restore changes placement; the child's independent hold survives.
        current = json.loads(json.loads((self.root / 'current.json').read_text())['envelope']['snapshotJson'])
        self.assertEqual(current['organization']['folders'][1]['disposition'], 'on_hold')
        self.assertEqual(len(current['organization']['conversations']), 1)
        root['disposition'] = 'normal'; organization['revision'] += 1
        self.receive(self.envelope(3))  # A merely named Archive is still normal source data.


if __name__ == '__main__': unittest.main()
