"""Offline exporter checks; no SSH, production paths, inference or job execution."""
import contextlib
import datetime as dt
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
import uuid

MODULE_PATH = Path(__file__).resolve().parents[1] / 'scripts/mac-memory/export.py'
SPEC = importlib.util.spec_from_file_location('mac_memory_export', MODULE_PATH)
exporter = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(exporter)
STAMP = 1792695600000


class ExportTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='ash-mac-export-test-')
        # macOS exposes its temporary directory through /var -> /private/var.
        # Use the resolved fixture location; production still rejects redirects.
        self.root = Path(self.temp.name).resolve()
        self.private = self.root / 'private'
        self.private.mkdir(mode=0o700)
        self.config = self.private / 'config.json'
        self.installation = str(uuid.uuid4())
        self.config.write_text(json.dumps({'protocolVersion': 1, 'installationId': self.installation, 'sourceOrigin': 'https://memory.example.test'}))
        self.config.chmod(0o600)
        self.workspace = self.root / 'workspace'
        self.workspace.mkdir()
        (self.workspace / 'MEMORY.md').write_text('# Saved preference\nUse short daily summaries.\n')
        self.memory = self.workspace / 'memory'
        self.memory.mkdir()
        for name in exporter.MEMORY_DIRECTORIES:
            (self.memory / name).mkdir()
        (self.memory / 'projects' / 'beacon.md').write_text('# Beacon\nA small prototype project.\n')
        self.state = self.root / 'state.sqlite'
        self.agent = self.root / 'agent.sqlite'
        with contextlib.closing(sqlite3.connect(self.state)) as db, db:
            db.executescript('''
                CREATE TABLE cron_jobs(job_id TEXT,agent_id TEXT,owner_agent_id TEXT,job_json TEXT);
                CREATE TABLE task_runs(task_id TEXT,runtime TEXT,agent_id TEXT,source_id TEXT,status TEXT,
                    created_at INTEGER,started_at INTEGER,ended_at INTEGER,last_event_at INTEGER,
                    child_session_key TEXT,detail_json TEXT,terminal_summary TEXT);
            ''')
        with contextlib.closing(sqlite3.connect(self.agent)) as db, db:
            db.execute('CREATE TABLE transcript_events(session_id TEXT,seq INTEGER,event_json TEXT)')
        self.job = str(uuid.uuid4())
        self.add_job(self.job)

    def tearDown(self):
        self.temp.cleanup()

    def add_job(self, job_id, name='Daily review', agent='main'):
        value = {'name': name, 'sessionTarget': 'isolated', 'delivery': {'mode': 'none'},
                 'payload': {'kind': 'agentTurn', 'message': 'PRIVATE PROMPT MUST NOT EXPORT'}}
        with contextlib.closing(sqlite3.connect(self.state)) as db, db:
            db.execute('INSERT INTO cron_jobs VALUES(?,?,?,?)', (job_id, agent, agent, json.dumps(value)))

    def add_run(self, status='succeeded', final='Reviewed the project and saved the next step.',
                attested=True, job=None, task=None, native_session=None, summary=None, plain=False):
        job = job or self.job
        task = task or str(uuid.uuid4())
        native_session = native_session or str(uuid.uuid4())
        summary = final if summary is None else summary
        detail = {'kind': 'cron-run', 'runAtMs': STAMP, 'durationMs': 5000,
                  'status': 'ok' if status == 'succeeded' else 'error',
                  'completionStatus': 'succeeded' if status == 'succeeded' else 'failed',
                  'sessionId': native_session, 'summary': summary,
                  'error': 'PRIVATE ERROR AND CREDENTIAL MUST NOT EXPORT'}
        with contextlib.closing(sqlite3.connect(self.state)) as db, db:
            db.execute('INSERT INTO task_runs VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
                       (task, 'cron', 'main', job, status, STAMP, STAMP, STAMP+5000, STAMP+5000,
                        'agent:main:cron:'+job, json.dumps(detail), summary))
        if final is not None:
            content = [{'type': 'thinking', 'thinking': 'PRIVATE REASONING MUST NOT EXPORT'}, {'type': 'text', 'text': final}]
            if plain:
                content = content[-1:]
            fingerprint = hashlib.sha256(json.dumps({'role': 'assistant', 'content': content}, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()[:32]
            message = {'role': 'assistant', 'content': content, 'timestamp': STAMP+4000,
                       '__openclaw': {'runId': native_session, 'mirrorOrigin': 'codex-app-server',
                                      'runTerminal': True, 'mirrorIdentity': 'synthetic-turn:assistant',
                                      'mirrorSourceFingerprint': fingerprint if attested else 'invalid'}}
            with contextlib.closing(sqlite3.connect(self.agent)) as db, db:
                db.execute('INSERT INTO transcript_events VALUES(?,?,?)',
                           (native_session, 1, json.dumps({'type': 'message', 'timestamp': exporter.iso(STAMP+4000), 'message': message})))
        return task, native_session

    def snapshot(self):
        return exporter.export_snapshot(self.config, self.workspace, self.state, self.agent,
                                        now=dt.datetime(2026, 10, 22, tzinfo=dt.timezone.utc))

    def test_scope_excludes_daily_lanes_evals_and_unrelated_files(self):
        (self.memory / '2026-10-22.md').write_text('PRIVATE DAILY PROMPT')
        for name in ('lanes', 'evals'):
            (self.memory / name).mkdir()
            (self.memory / name / 'snapshot.md').write_text('PRIVATE ASSEMBLED CONTEXT')
        (self.workspace / 'USER.md').write_text('PRIVATE USER PROMPT')
        value = self.snapshot()
        self.assertEqual(value['coverage'], {'memoryFiles': 2, 'backgroundRuns': 0})
        self.assertNotIn('PRIVATE', json.dumps(value))

    def test_stable_ids_survive_revision_and_absence_is_complete_inventory(self):
        first = self.snapshot()
        file = self.memory / 'projects/beacon.md'
        old = next(row for row in first['records'] if row['title'] == 'Beacon')
        file.write_text('# Beacon\nThe next step has changed.\n')
        new = next(row for row in self.snapshot()['records'] if row['title'] == 'Beacon')
        self.assertEqual(old['id'], new['id'])
        self.assertNotEqual(old['text'], new['text'])
        file.unlink()
        value = self.snapshot()
        self.assertTrue(value['complete'])
        self.assertNotIn(old['id'], [row['id'] for row in value['records']])

    def test_attested_final_text_only_no_reasoning_prompts_or_errors(self):
        self.add_run()
        value = self.snapshot()
        run = next(row for row in value['records'] if row['kind'] == 'background_run')
        self.assertEqual(run['outcome'], 'succeeded')
        self.assertIn('Reviewed the project', run['text'])
        self.assertNotIn('PRIVATE', json.dumps(value))
        self.assertEqual(value['coverage']['backgroundRuns'], 1)

    def test_unattested_or_mismatching_summary_never_becomes_report(self):
        self.add_run(attested=False)
        self.add_run(summary='Different summary')
        for row in self.snapshot()['records']:
            if row['kind'] == 'background_run':
                self.assertIn(exporter.NO_REPORT, row['text'])
                self.assertNotIn('Reviewed the project', row['text'])

    def test_changed_plain_mirror_recovers_only_original_fingerprint_bound_summary(self):
        original = '**Next step:** review the saved project plan.'
        self.add_run(final=original, plain=True)
        with contextlib.closing(sqlite3.connect(self.agent)) as db, db:
            event = json.loads(db.execute('select event_json from transcript_events').fetchone()[0])
            event['message']['content'][0]['text'] += '*'
            db.execute('update transcript_events set event_json=?', (json.dumps(event),))
        before = (self.state.read_bytes(), self.agent.read_bytes())
        run = next(row for row in self.snapshot()['records'] if row['kind'] == 'background_run')
        self.assertIn(original, run['text'])
        self.assertNotIn(original + '*', run['text'])
        self.assertNotIn(exporter.NO_REPORT, run['text'])
        self.assertEqual(before, (self.state.read_bytes(), self.agent.read_bytes()))

    def test_changed_mirror_cannot_promote_unbound_summary_or_mixed_content(self):
        for plain, summary in ((True, 'Unattested replacement'), (False, None)):
            _, session = self.add_run(plain=plain, summary=summary)
            with contextlib.closing(sqlite3.connect(self.agent)) as db, db:
                event = json.loads(db.execute('select event_json from transcript_events where session_id=?', (session,)).fetchone()[0])
                event['message']['content'][-1]['text'] += '*'
                db.execute('update transcript_events set event_json=? where session_id=?', (json.dumps(event), session))
        for run in self.snapshot()['records']:
            if run['kind'] == 'background_run':
                self.assertIn(exporter.NO_REPORT, run['text'])

    def test_plain_mirror_recovery_still_requires_agreement_and_native_scope(self):
        for bad in ('detail', 'origin', 'time', 'fingerprint'):
            task, session = self.add_run(plain=True)
            with contextlib.closing(sqlite3.connect(self.agent)) as db, db:
                event = json.loads(db.execute('select event_json from transcript_events where session_id=?', (session,)).fetchone()[0])
                event['message']['content'][0]['text'] += '*'
                if bad == 'origin':
                    event['message']['__openclaw']['mirrorOrigin'] = 'untrusted'
                elif bad == 'time':
                    event['timestamp'] = exporter.iso(STAMP + 60000)
                elif bad == 'fingerprint':
                    event['message']['__openclaw']['mirrorSourceFingerprint'] = 'invalid'
                db.execute('update transcript_events set event_json=? where session_id=?', (json.dumps(event), session))
            if bad == 'detail':
                with contextlib.closing(sqlite3.connect(self.state)) as db, db:
                    detail = json.loads(db.execute('select detail_json from task_runs where task_id=?', (task,)).fetchone()[0])
                    detail['summary'] = 'Different detail summary'
                    db.execute('update task_runs set detail_json=? where task_id=?', (json.dumps(detail), task))
        for run in self.snapshot()['records']:
            if run['kind'] == 'background_run':
                self.assertIn(exporter.NO_REPORT, run['text'])

    def test_failed_attempt_and_later_success_remain_separate(self):
        self.add_run(status='failed', final=None)
        self.add_run()
        rows = [row for row in self.snapshot()['records'] if row['kind'] == 'background_run']
        self.assertEqual(sorted(row['outcome'] for row in rows), ['failed', 'succeeded'])
        self.assertEqual(len({row['id'] for row in rows}), 2)
        self.assertIn(exporter.NO_REPORT, next(row['text'] for row in rows if row['outcome'] == 'failed'))

    def test_removed_diagnostic_and_other_agent_jobs_excluded(self):
        self.add_run(job=str(uuid.uuid4()))
        diagnostic = str(uuid.uuid4())
        self.add_job(diagnostic, 'Ash shared memory disposable verification unit-test')
        self.add_run(job=diagnostic)
        other = str(uuid.uuid4())
        self.add_job(other, agent='other')
        self.add_run(job=other)
        self.assertEqual(self.snapshot()['coverage']['backgroundRuns'], 0)

    def test_symlink_refused(self):
        target = self.root / 'outside.md'
        target.write_text('PRIVATE OUTSIDE FILE')
        link = self.memory / 'people' / 'link.md'
        try:
            link.symlink_to(target)
        except OSError:
            self.skipTest('Symlink creation unavailable on host.')
        with self.assertRaisesRegex(exporter.ExportError, 'symlink'):
            self.snapshot()

    def test_wrong_config_origin_and_nul_memory_rejected(self):
        config = json.loads(self.config.read_text())
        config['sourceOrigin'] = 'https://memory.example.test/path'
        self.config.write_text(json.dumps(config))
        with self.assertRaises(exporter.ExportError):
            self.snapshot()
        config['sourceOrigin'] = 'https://memory.example.test'
        self.config.write_text(json.dumps(config))
        (self.memory / 'preferences' / 'bad.md').write_text('bad\0value')
        with self.assertRaises(exporter.ExportError):
            self.snapshot()

    def test_raw_mail_replica_and_credentials_not_exported(self):
        file = self.memory / 'preferences/bad.md'
        for text in ('From: a\nTo: b\nSubject: captured mail\nBody',
                     '[SHARED ASH MEMORY — copied reference]',
                     'Authorization: Bearer ' + 'x'*40):
            file.write_text(text, encoding='utf-8')
            with self.assertRaisesRegex(exporter.ExportError, 'excluded_source'):
                self.snapshot()

    def test_oversized_file_snapshot_and_report_fail_without_truncation(self):
        file = self.memory / 'projects/beacon.md'
        file.write_bytes(b'x' * (exporter.MAX_FILE_BYTES + 1))
        with self.assertRaisesRegex(exporter.ExportError, 'byte_bound'):
            self.snapshot()
        file.write_text('# Beacon\nSmall again.')
        with patch.object(exporter, 'MAX_SNAPSHOT_BYTES', 10):
            with self.assertRaisesRegex(exporter.ExportError, 'snapshot_exceeds'):
                self.snapshot()
        self.add_run(final='x' * (exporter.MAX_REPORT_BYTES + 1))
        with self.assertRaisesRegex(exporter.ExportError, 'final_report_exceeds'):
            self.snapshot()

    def test_read_race_fails_complete_snapshot(self):
        original = exporter.background_records
        def changed(*args):
            result = original(*args)
            (self.workspace / 'MEMORY.md').write_text('# Changed\nChanged during export.')
            return result
        with patch.object(exporter, 'background_records', side_effect=changed):
            with self.assertRaisesRegex(exporter.ExportError, 'source_changed'):
                self.snapshot()

    def test_database_stays_unchanged(self):
        self.add_run()
        before = (self.state.read_bytes(), self.agent.read_bytes())
        self.snapshot()
        self.assertEqual(before, (self.state.read_bytes(), self.agent.read_bytes()))

    def test_invalid_success_cannot_be_promoted(self):
        self.add_run()
        with contextlib.closing(sqlite3.connect(self.state)) as db, db:
            value = json.loads(db.execute('select detail_json from task_runs').fetchone()[0])
            value['completionStatus'] = 'failed'
            db.execute('update task_runs set detail_json=?', (json.dumps(value),))
        with self.assertRaisesRegex(exporter.ExportError, 'inconsistent_terminal'):
            self.snapshot()

    def test_excluded_history_is_not_materialized_and_eligible_detail_is_bounded(self):
        self.add_run(job=str(uuid.uuid4()), final=None)
        with contextlib.closing(sqlite3.connect(self.state)) as db, db:
            db.execute('update task_runs set detail_json=?', ('x' * (512 * 1024),))
        self.assertEqual(self.snapshot()['coverage']['backgroundRuns'], 0)
        self.add_run()
        with contextlib.closing(sqlite3.connect(self.state)) as db, db:
            db.execute('update task_runs set detail_json=? where source_id=?',
                       ('x' * (256 * 1024 + 1), self.job))
        with self.assertRaisesRegex(exporter.ExportError, 'run_detail_exceeds_bound'):
            self.snapshot()

    def test_native_terminal_evidence_is_bounded_before_materialization(self):
        self.add_run()
        with contextlib.closing(sqlite3.connect(self.agent)) as db, db:
            event = json.loads(db.execute('select event_json from transcript_events').fetchone()[0])
            event['message']['content'][0]['thinking'] = 'x' * (2 * 1024 * 1024)
            db.execute('update transcript_events set event_json=?', (json.dumps(event),))
        with self.assertRaisesRegex(exporter.ExportError, 'terminal_evidence_exceeds_bound'):
            self.snapshot()

    def test_failure_emits_only_sanitized_stderr_and_no_stdout(self):
        class Capture(io.StringIO):
            def __init__(self):
                super().__init__()
                self.buffer = io.BytesIO()
        capture = Capture()
        with patch.object(exporter, 'export_snapshot', side_effect=OSError('PRIVATE PATH OR SECRET')), \
                patch.object(exporter.sys, 'stdout', capture), contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertEqual(exporter.main(), 1)
            self.assertEqual(capture.buffer.getvalue(), b'')
            self.assertNotIn('PRIVATE', err.getvalue())
            self.assertEqual(json.loads(err.getvalue())['error'], 'bounded_export_failed')


if __name__ == '__main__':
    unittest.main()
