#!/usr/bin/env python3
"""Read-only, bounded export of main-agent curated memory and background outcomes.

Stdout is private snapshot data. Callers must capture it privately, never log it.
Errors are fixed codes on stderr and leave stdout empty. No inference or actions.
"""
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import uuid
from urllib.parse import urlsplit

HOME = Path('/Users/joelzachary')
CONFIG = HOME / '.ash/shared-memory/config.json'
WORKSPACE = HOME / '.openclaw/workspace'
STATE_DB = HOME / '.openclaw/state/openclaw.sqlite'
AGENT_DB = HOME / '.openclaw/agents/main/agent/openclaw-agent.sqlite'
MEMORY_DIRECTORIES = ('preferences', 'open-loops', 'projects', 'decisions', 'people')
MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024
MAX_FILE_BYTES = 256 * 1024
MAX_REPORT_BYTES = 64 * 1024
MAX_RECORDS = 2000
OUTCOMES = {'succeeded': 'succeeded', 'failed': 'failed', 'error': 'failed',
            'cancelled': 'cancelled', 'interrupted': 'cancelled', 'timed_out': 'timed_out',
            'skipped': 'skipped', 'superseded': 'skipped'}
NO_REPORT = 'No verified final report is retained.'


class ExportError(Exception):
    pass


def require(condition, code):
    if not condition:
        raise ExportError(code)


def iso(value):
    if isinstance(value, dt.datetime):
        return value.astimezone(dt.timezone.utc).isoformat().replace('+00:00', 'Z')
    require(type(value) in (int, float) and value > 0, 'invalid_source_timestamp')
    return dt.datetime.fromtimestamp(value / 1000, dt.timezone.utc).isoformat().replace('+00:00', 'Z')


def millis(value):
    if type(value) in (int, float):
        return value if value > 0 else None
    if isinstance(value, str):
        try:
            parsed = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
            return parsed.timestamp() * 1000 if parsed.tzinfo else None
        except (ValueError, OverflowError):
            return None
    return None


def fingerprint(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_size,
            info.st_mtime_ns, info.st_ctime_ns if os.name != 'nt' else None)


def inspect_path(path, directory=False, private=False):
    info = path.lstat()
    require(not stat.S_ISLNK(info.st_mode), 'symlink_source_refused')
    require(stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode), 'invalid_source_type')
    if os.name != 'nt':
        require(info.st_uid == os.getuid(), 'source_owner_mismatch')
        if private:
            require(not info.st_mode & 0o077, 'configuration_not_private')
    return info


def stable_read(path, maximum, observed=None, private=False):
    before = inspect_path(path, private=private)
    require(before.st_size <= maximum, 'source_exceeds_byte_bound')
    descriptor = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
    with os.fdopen(descriptor, 'rb') as stream:
        require(fingerprint(os.fstat(stream.fileno())) == fingerprint(before), 'source_changed_during_read')
        data = stream.read(maximum + 1)
        require(len(data) <= maximum and fingerprint(os.fstat(stream.fileno())) == fingerprint(before), 'source_changed_during_read')
    require(fingerprint(path.lstat()) == fingerprint(before), 'source_changed_during_read')
    if observed is not None:
        observed[path] = fingerprint(before)
    return data, before


def load_config(path):
    inspect_path(path.parent, directory=True, private=True)
    require(path.parent.resolve() == path.parent.absolute(), 'configuration_path_redirected')
    raw, unused = stable_read(path, 8192, private=True)
    value = json.loads(raw)
    require(type(value) is dict and set(value) == {'protocolVersion', 'installationId', 'sourceOrigin'}
            and type(value['protocolVersion']) is int and value['protocolVersion'] == 1, 'invalid_configuration')
    identifier = str(uuid.UUID(value['installationId']))
    require(identifier == value['installationId'].lower(), 'invalid_installation_identity')
    origin = value['sourceOrigin']
    require(isinstance(origin, str) and len(origin) <= 2048, 'invalid_source_origin')
    parsed = urlsplit(origin)
    require(parsed.scheme == 'https' and parsed.hostname and not parsed.username and not parsed.password
            and not parsed.path and not parsed.query and not parsed.fragment
            and origin == 'https://' + parsed.netloc and parsed.netloc == parsed.netloc.lower(), 'invalid_source_origin')
    return value


def validate_text(text, maximum, label):
    require(isinstance(text, str) and bool(text.strip()) and '\0' not in text
            and len(text.encode('utf-16-le')) // 2 <= maximum, label)


def reference_text_allowed(text):
    # These are high-confidence raw-source/credential markers, not broad words
    # such as "password" or personal email addresses used in contact memories.
    if any(value in text for value in ('[SHARED ASH MEMORY —', '"upstreamUserText"',
                                       '-----BEGIN PRIVATE KEY-----', '-----BEGIN OPENSSH PRIVATE KEY-----')):
        return False
    if re.search(r'(?i)\b(?:sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}|Bearer\s+[A-Za-z0-9._~-]{24,})', text):
        return False
    if re.search(r'(?im)^\s*(?:authorization|access_token|refresh_token|api_key)\s*[:=]\s*\S{12,}', text):
        return False
    headers = {match.lower() for match in re.findall(r'(?im)^(From|To|Subject|Date):', text)}
    if {'from', 'to', 'subject'} <= headers:
        return False
    if re.search(r'(?im)^\s*(?:<analysis>|<thinking>|<think>|##?\s+(?:hidden reasoning|assistant reasoning))', text):
        return False
    return True


def inventory_files(workspace):
    workspace = workspace.absolute()
    inspect_path(workspace, directory=True)
    require(workspace.resolve() == workspace, 'workspace_path_redirected')
    observed, files, seen = {}, [], set()

    def add_file(path):
        info = inspect_path(path)
        require(path.resolve().is_relative_to(workspace), 'source_outside_workspace')
        identity = (info.st_dev, info.st_ino)
        if identity not in seen:
            seen.add(identity)
            files.append(path)
            require(len(files) <= MAX_RECORDS, 'record_count_exceeded')

    def visit(directory):
        before = inspect_path(directory, directory=True)
        observed[directory] = fingerprint(before)
        require(len(observed) <= 4000, 'directory_count_exceeded')
        for path in sorted(directory.iterdir(), key=lambda item: item.name):
            info = path.lstat()
            require(not stat.S_ISLNK(info.st_mode), 'symlink_source_refused')
            if stat.S_ISDIR(info.st_mode):
                visit(path)
            elif path.suffix.lower() == '.md':
                add_file(path)
        require(fingerprint(directory.lstat()) == fingerprint(before), 'source_changed_during_read')

    # Record parent inventories too, so a rename/removal between enumeration and
    # final validation cannot become a misleading complete deletion snapshot.
    observed[workspace] = fingerprint(workspace.lstat())
    for name in ('MEMORY.md', 'memory.md'):
        path = workspace / name
        if path.exists() or path.is_symlink():
            add_file(path)
    memory = workspace / 'memory'
    if memory.exists() or memory.is_symlink():
        inspect_path(memory, directory=True)
        observed[memory] = fingerprint(memory.lstat())
        for name in MEMORY_DIRECTORIES:
            directory = memory / name
            if directory.exists() or directory.is_symlink():
                visit(directory)
    return files, observed


def memory_records(workspace, installation_id):
    paths, observed = inventory_files(workspace)
    namespace = uuid.UUID(installation_id)
    records = []
    total_bytes = 0
    for path in paths:
        data, info = stable_read(path, MAX_FILE_BYTES, observed)
        total_bytes += len(data)
        require(total_bytes <= MAX_SNAPSHOT_BYTES, 'snapshot_exceeds_byte_bound')
        text = data.decode('utf-8')
        validate_text(text, MAX_FILE_BYTES, 'invalid_memory_text')
        require(reference_text_allowed(text), 'memory_contains_excluded_source_material')
        relative = path.relative_to(workspace).as_posix()
        # Canonical spelling handles the Mac's case-insensitive filesystem.
        stable_path = relative.casefold()
        heading = re.search(r'(?m)^#{1,6}\s+([^\n]+)', text)
        title = heading.group(1).strip().lstrip('\ufeff') if heading else path.stem.replace('-', ' ').replace('_', ' ')
        validate_text(title, 300, 'memory_title_exceeds_bound')
        category = relative.split('/')[1].replace('-', ' ').title() if '/' in relative else 'Long-term notes'
        updated = iso(info.st_mtime_ns / 1000000)
        records.append({'id': str(uuid.uuid5(namespace, 'memory_file:' + stable_path)),
                        'kind': 'memory_file', 'title': title, 'text': text,
                        'occurredAt': updated, 'updatedAt': updated, 'outcome': 'saved',
                        'sourceLabel': 'Mac memory · ' + category})
    return records, observed


def database(path):
    inspect_path(path)
    require(path.resolve() == path.absolute(), 'database_path_redirected')
    return path.absolute().as_uri() + '?mode=ro'


def final_report(db, row, detail):
    session_id = detail.get('sessionId')
    if not isinstance(session_id, str) or not session_id or not isinstance(row['child_session_key'], str):
        return None, None
    key = row['child_session_key']
    expected = r'agent:main:cron:' + re.escape(row['source_id']) + r'(?::run:[A-Za-z0-9_-]+)?'
    if not re.fullmatch(expected, key):
        return None, None
    evidence_where = ("WHERE session_id=? AND json_extract(event_json,'$.message.role')='assistant' "
                      "AND json_extract(event_json,'$.message.__openclaw.runTerminal')=1")
    sizes = db.execute('SELECT count(*) AS count,coalesce(sum(length(CAST(event_json AS BLOB))),0) AS bytes '
                       'FROM agent.transcript_events ' + evidence_where, (session_id,)).fetchone()
    require(sizes['count'] <= 100 and sizes['bytes'] <= 2 * 1024 * 1024, 'terminal_evidence_exceeds_bound')
    rows = db.execute('SELECT event_json FROM agent.transcript_events ' + evidence_where + ' ORDER BY seq',
                      (session_id,)).fetchall()
    start = detail.get('runAtMs') or row['started_at'] or row['created_at']
    end = row['ended_at']
    candidates = {}
    for item in rows:
        event = json.loads(item['event_json'])
        message = event.get('message', {})
        meta = message.get('__openclaw', {})
        at = millis(event.get('timestamp')) or millis(message.get('timestamp'))
        if not isinstance(meta, dict) or meta.get('runId') != session_id or meta.get('mirrorOrigin') != 'codex-app-server' or meta.get('runTerminal') is not True or not isinstance(meta.get('mirrorIdentity'), str) or not meta['mirrorIdentity'] or at is None or not start - 2000 <= at <= end + 2000:
            continue
        content = message.get('content')
        if not isinstance(content, list):
            continue
        # Export only final visible text, never thinking/reasoning, tool parts,
        # upstream prompts or other private runtime metadata.
        source = {'role': 'assistant', 'content': content}
        digest = hashlib.sha256(json.dumps(source, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()[:32]
        if meta.get('mirrorSourceFingerprint') != digest:
            # The stored visible mirror can differ from its original native text.
            # Recover only a single plain text part whose agreed task summaries
            # reproduce that ORIGINAL native fingerprint. A summary alone is
            # never evidence, and mixed/hidden content cannot take this path.
            summary = row['terminal_summary']
            if (len(content) != 1 or not isinstance(content[0], dict)
                    or set(content[0]) != {'type', 'text'} or content[0].get('type') != 'text'
                    or not isinstance(summary, str) or summary != detail.get('summary')
                    or not summary.strip()):
                continue
            require(len(summary.encode()) <= MAX_REPORT_BYTES, 'final_report_exceeds_bound')
            restored = [{'type': 'text', 'text': summary}]
            digest = hashlib.sha256(json.dumps({'role': 'assistant', 'content': restored},
                                    ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()[:32]
            if meta.get('mirrorSourceFingerprint') != digest:
                continue
            content = restored
        text = '\n'.join(part['text'] for part in content if isinstance(part, dict)
                         and part.get('type') == 'text' and isinstance(part.get('text'), str))
        require(len(text.encode()) <= MAX_REPORT_BYTES, 'final_report_exceeds_bound')
        if not text.strip() or text != row['terminal_summary'] or text != detail.get('summary'):
            continue
        if not reference_text_allowed(text):
            continue
        validate_text(text, MAX_REPORT_BYTES, 'invalid_final_report')
        identity = meta['mirrorIdentity']
        require(identity not in candidates or candidates[identity][0] == text, 'conflicting_final_reports')
        candidates[identity] = (text, at)
    if len(candidates) != 1:
        return None, None
    return next(iter(candidates.values()))


def background_records(state_path, agent_path, installation_id):
    db = sqlite3.connect(database(state_path), uri=True, timeout=5)
    db.row_factory = sqlite3.Row
    try:
        db.execute('ATTACH DATABASE ? AS agent', (database(agent_path),))
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')
        deadline = dt.datetime.now(dt.timezone.utc).timestamp() + 15
        db.set_progress_handler(lambda: int(dt.datetime.now(dt.timezone.utc).timestamp() > deadline), 5000)
        job_sizes = db.execute('SELECT count(*) AS count,coalesce(sum(length(CAST(job_json AS BLOB))),0) AS bytes,'
                               'coalesce(max(length(CAST(job_json AS BLOB))),0) AS largest FROM cron_jobs').fetchone()
        require(job_sizes['count'] <= 2000 and job_sizes['bytes'] <= 8 * 1024 * 1024,
                'job_inventory_exceeds_bound')
        require(job_sizes['largest'] <= 256 * 1024, 'job_definition_exceeds_bound')
        jobs = db.execute('SELECT job_id,agent_id,owner_agent_id,job_json FROM cron_jobs').fetchall()
        allowed = {}
        for row in jobs:
            if row['agent_id'] not in (None, 'main') or row['owner_agent_id'] not in (None, 'main'):
                continue
            require(len(row['job_json'].encode()) <= 256 * 1024, 'job_definition_exceeds_bound')
            job = json.loads(row['job_json'])
            name = job.get('name')
            require(isinstance(name, str) and name.strip(), 'invalid_job_name')
            if name.startswith('Ash shared memory disposable verification '):
                continue
            if job.get('sessionTarget') not in ('main', 'isolated', None):
                continue
            delivery = job.get('delivery') or {}
            if delivery.get('mode') not in (None, 'none') and delivery.get('channel') not in ('internal', 'webchat'):
                continue
            allowed[row['job_id']] = job
        run_where = ("WHERE runtime='cron' AND agent_id='main' AND status IN "
                     "('succeeded','failed','error','cancelled','interrupted','timed_out','skipped','superseded') "
                     "AND source_id IN (SELECT value FROM json_each(?))")
        source_ids = (json.dumps(list(allowed)),)
        sizes = db.execute('SELECT count(*) AS count,'
                           'coalesce(sum(length(CAST(detail_json AS BLOB))+length(CAST(coalesce(terminal_summary,\'\') AS BLOB))),0) AS bytes,'
                           'coalesce(max(length(CAST(detail_json AS BLOB))),0) AS detailMax,'
                           'coalesce(max(length(CAST(terminal_summary AS BLOB))),0) AS summaryMax '
                           'FROM task_runs ' + run_where, source_ids).fetchone()
        require(sizes['count'] <= MAX_RECORDS and sizes['bytes'] <= 2 * MAX_SNAPSHOT_BYTES,
                'background_inventory_exceeds_bound')
        require(sizes['detailMax'] <= 256 * 1024, 'run_detail_exceeds_bound')
        require(sizes['summaryMax'] <= MAX_REPORT_BYTES, 'final_report_exceeds_bound')
        rows = db.execute('SELECT task_id,source_id,status,created_at,started_at,ended_at,last_event_at,'
                          'child_session_key,detail_json,terminal_summary FROM task_runs ' + run_where +
                          ' ORDER BY created_at,task_id', source_ids).fetchall()
        records = []
        namespace = uuid.UUID(installation_id)
        for row in rows:
            if row['source_id'] not in allowed:
                continue
            require(len(records) < MAX_RECORDS, 'record_count_exceeded')
            require(row['ended_at'] is not None, 'terminal_run_missing_end')
            raw_detail = row['detail_json'] or '{}'
            require(len(raw_detail.encode()) <= 256 * 1024, 'run_detail_exceeds_bound')
            detail = json.loads(raw_detail)
            require(isinstance(detail, dict) and detail.get('kind') == 'cron-run', 'invalid_terminal_run')
            outcome = OUTCOMES[row['status']]
            if outcome == 'succeeded':
                require(detail.get('status') == 'ok' and detail.get('completionStatus') == 'succeeded', 'inconsistent_terminal_success')
            report, report_at = final_report(db, row, detail)
            if report is None:
                text = 'Recorded outcome: ' + outcome.replace('_', ' ') + '. ' + NO_REPORT
            else:
                text = ('Recorded outcome: ' + outcome.replace('_', ' ') + '. The retained assistant report follows; '
                        'individual action claims have not been independently verified.\n\n' + report)
            require(len(text.encode()) <= MAX_REPORT_BYTES, 'final_report_exceeds_bound')
            title = allowed[row['source_id']]['name']
            validate_text(title, 300, 'background_title_exceeds_bound')
            started = detail.get('runAtMs') or row['started_at'] or row['created_at']
            updated = max(row['ended_at'], report_at or 0)
            records.append({'id': str(uuid.uuid5(namespace, 'background_run:' + row['task_id'])),
                            'kind': 'background_run', 'title': title, 'text': text,
                            'occurredAt': iso(started), 'updatedAt': iso(updated), 'outcome': outcome,
                            'sourceLabel': 'Mac background work'})
        return records
    finally:
        db.rollback()
        db.close()


def export_snapshot(config_path=CONFIG, workspace=WORKSPACE, state_path=STATE_DB, agent_path=AGENT_DB, now=None):
    config = load_config(Path(config_path))
    memories, observed = memory_records(Path(workspace).absolute(), config['installationId'])
    runs = background_records(Path(state_path), Path(agent_path), config['installationId'])
    require(len(memories) + len(runs) <= MAX_RECORDS, 'record_count_exceeded')
    for path, expected in observed.items():
        require(fingerprint(path.lstat()) == expected, 'source_changed_during_export')
    records = sorted(memories + runs, key=lambda record: record['id'])
    require(len({record['id'] for record in records}) == len(records), 'duplicate_source_identity')
    result = {'formatVersion': 1, 'installationId': config['installationId'], 'sourceOrigin': config['sourceOrigin'],
              'generatedAt': iso(now or dt.datetime.now(dt.timezone.utc)), 'complete': True,
              'records': records, 'coverage': {'memoryFiles': len(memories), 'backgroundRuns': len(runs)}}
    encoded = json.dumps(result, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    require(len(encoded) <= MAX_SNAPSHOT_BYTES, 'snapshot_exceeds_byte_bound')
    return result


def main():
    try:
        result = export_snapshot()
        output = json.dumps(result, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        sys.stdout.buffer.write(output)
        return 0
    except ExportError as error:
        print(json.dumps({'ok': False, 'error': str(error)}), file=sys.stderr)
    except Exception:
        print(json.dumps({'ok': False, 'error': 'bounded_export_failed'}), file=sys.stderr)
    return 1


if __name__ == '__main__':
    sys.exit(main())
