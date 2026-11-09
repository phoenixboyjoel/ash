'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { selectProfileRoot: selectRoot, checkStorageRootSync, profilePaths, resolveOwnerProfile, rememberProfile, reconnectProfile } = require('./profile.cjs');

const windowsOnly = { skip: process.platform !== 'win32' };
const selectProfileRoot = options => selectRoot({ realpathSync: value => value, ...options });
function markerSet(values) { const set = new Set(values.map(value => path.win32.normalize(value).toLowerCase())); return value => set.has(path.win32.normalize(value).toLowerCase()); }
test('known local folder wins over a stale environment, preserving established user data', () => {
  const root = selectProfileRoot({ knownLocalAppData: 'C:/Users/owner/AppData/Local', environmentLocalAppData: 'D:/stale',
    existsSync: markerSet(['C:/Users/owner/AppData/Local/ASH/User Data', 'D:/stale/ASH/desktop-profile.json']) });
  assert.equal(root, 'C:\\Users\\owner\\AppData\\Local\\ASH');
});
test('an established home-based local folder wins over stale environment when the Windows query is unavailable', () => {
  for (const knownLocalAppData of [undefined, '', '../invalid']) {
    for (const marker of ['desktop-profile.json', 'User Data', 'User Data/desktop-profile.last-good.json']) {
      const events = [];
      const root = selectProfileRoot({ knownLocalAppData, home: 'C:/Users/owner', environmentLocalAppData: 'D:/stale',
        existsSync: markerSet([`C:/Users/owner/AppData/Local/ASH/${marker}`, 'D:/stale/ASH/desktop-profile.json']), report: code => events.push(code) });
      assert.equal(root, 'C:\\Users\\owner\\AppData\\Local\\ASH');
      assert.equal(events[0], 'profile_root_home_fallback');
      assert.equal(events[1], marker === 'desktop-profile.json' ? 'profile_pointers_primary_only'
        : marker === 'User Data' ? 'profile_pointers_missing' : 'profile_pointers_last_good_only');
    }
  }
});
test('a Windows known-folder session retains authority over home and environment fallbacks', () => {
  const events = [];
  const root = selectProfileRoot({ knownLocalAppData: 'D:/canonical-local', home: 'C:/Users/owner', environmentLocalAppData: 'E:/stale',
    existsSync: markerSet(['D:/canonical-local/ASH/User Data', 'C:/Users/owner/AppData/Local/ASH/desktop-profile.json', 'E:/stale/ASH/desktop-profile.json']),
    report: code => events.push(code) });
  assert.equal(root, 'D:\\canonical-local\\ASH');
  assert.deepEqual(events, ['profile_root_known_folder', 'profile_pointers_missing']);
});
test('unestablished canonical roots do not silently choose between multiple established alternatives', () => {
  const markers = markerSet(['D:/legacy/ASH/desktop-profile.json', 'E:/roaming/ASH/User Data']);
  const input = { home: 'C:/Users/owner', environmentLocalAppData: 'D:/legacy', roamingAppData: 'E:/roaming', existsSync: markers };
  assert.throws(() => selectProfileRoot(input), { code: 'profile_root_conflict' });
  assert.throws(() => selectProfileRoot({ ...input, knownLocalAppData: 'C:/canonical' }), { code: 'profile_root_conflict' });
});
test('root selection reports only fixed source and pointer presence codes after safety checks', () => {
  for (const [base, source] of [['knownLocalAppData', 'known_folder'], ['environmentLocalAppData', 'environment'], ['roamingAppData', 'roaming']]) {
    for (const [markers, presence] of [[[], 'missing'], [['desktop-profile.json'], 'primary_only'],
      [['User Data/desktop-profile.last-good.json'], 'last_good_only'], [['desktop-profile.json', 'User Data/desktop-profile.last-good.json'], 'both']]) {
      const events = [], root = 'C:/sensitive-location/ASH';
      assert.equal(selectProfileRoot({ [base]: 'C:/sensitive-location', existsSync: markerSet(markers.map(marker => `${root}/${marker}`)), report: code => events.push(code) }),
        'C:\\sensitive-location\\ASH');
      assert.deepEqual(events, [`profile_root_${source}`, `profile_pointers_${presence}`]);
      assert.ok(!JSON.stringify(events).includes('sensitive-location'));
    }
  }
  const events = [];
  assert.throws(() => selectProfileRoot({ home: 'C:/Users/owner', existsSync: () => true,
    realpathSync: () => 'C:/Users/owner/OneDrive/redirected', report: code => events.push(code) }), { code: 'profile_root_unavailable' });
  assert.deepEqual(events, []);
  assert.equal(selectProfileRoot({ home: 'C:/Users/owner', existsSync: () => false, report: () => { throw new Error('unavailable diagnostic sink'); } }),
    'C:\\Users\\owner\\.ash-desktop');
});
test('root resolution uses bounded exact fallbacks, never cwd or a relative path', () => {
  assert.equal(selectProfileRoot({ home: 'C:/Users/owner', existsSync: () => false }), 'C:\\Users\\owner\\.ash-desktop');
  assert.equal(selectProfileRoot({ home: 'C:/Users/owner', roamingAppData: 'C:/Users/owner/AppData/Roaming',
    existsSync: markerSet(['C:/Users/owner/AppData/Roaming/ASH/User Data']) }), 'C:\\Users\\owner\\AppData\\Roaming\\ASH');
  for (const input of [{}, { home: '../owner' }, { environmentLocalAppData: 'C:/Users/owner/OneDrive/Local' }, { home: '\\\\host\\share' }]) {
    assert.throws(() => selectProfileRoot({ ...input, existsSync: () => false }), /profile_root_unavailable/);
  }
});
test('missing or malformed environment cannot move an established Windows session root', () => {
  for (const environmentLocalAppData of [undefined, '', '../relative', 'C:/OneDrive/Local']) {
    assert.equal(selectProfileRoot({ knownLocalAppData: 'C:/Users/owner/AppData/Local', environmentLocalAppData,
      roamingAppData: 'C:/Users/owner/AppData/Roaming', existsSync: markerSet(['C:/Users/owner/AppData/Local/ASH/User Data']) }),
    'C:\\Users\\owner\\AppData\\Local\\ASH');
  }
});
test('multiple established fallback roots require a choice; an explicit primary resolves it next launch', () => {
  const input = { knownLocalAppData: 'C:/canonical', environmentLocalAppData: 'D:/legacy', roamingAppData: 'C:/roaming' };
  assert.throws(() => selectProfileRoot({ ...input, existsSync: markerSet(['D:/legacy/ASH/desktop-profile.json', 'C:/roaming/ASH/User Data']) }),
    error => error.code === 'profile_root_conflict' && error.root === undefined);
  assert.equal(selectProfileRoot({ ...input, existsSync: markerSet(['C:/canonical/ASH/desktop-profile.json', 'D:/legacy/ASH/desktop-profile.json', 'C:/roaming/ASH/User Data']) }), 'C:\\canonical\\ASH');
});
test('normalization cannot conceal a OneDrive write root', () => {
  assert.throws(() => profilePaths('C:/safe/../OneDrive - Work/ASH'), /profile_root_unavailable/);
  assert.throws(() => profilePaths('C:/safe/ASH:stream'), /profile_root_unavailable/);
});

test('an explicitly registered stable home wins over legacy workspace and cache roots', () => {
  const home = 'C:/Users/owner', stable = 'C:/Users/owner/.ash-desktop';
  for (const marker of ['desktop-profile.json', 'User Data/desktop-profile.last-good.json']) {
    const events = [];
    const root = selectProfileRoot({ home, knownLocalAppData: `${home}/AppData/Local`, environmentLocalAppData: 'D:/legacy',
      existsSync: markerSet([`${stable}/${marker}`, `${home}/AppData/Local/ASH/desktop-profile.json`, `${home}/AppData/Local/ASH/User Data`, 'D:/legacy/ASH/desktop-profile.json']),
      report: code => events.push(code) });
    assert.equal(root, 'C:\\Users\\owner\\.ash-desktop');
    assert.equal(events[0], 'profile_root_stable_home');
    assert.equal(events[1], marker === 'desktop-profile.json' ? 'profile_pointers_primary_only' : 'profile_pointers_last_good_only');
  }
});

test('cache-only stable home does not steal an established legacy workspace', () => {
  const root = selectProfileRoot({ home: 'C:/Users/owner', knownLocalAppData: 'C:/Users/owner/AppData/Local',
    existsSync: markerSet(['C:/Users/owner/.ash-desktop/User Data', 'C:/Users/owner/AppData/Local/ASH/desktop-profile.json']) });
  assert.equal(root, 'C:\\Users\\owner\\AppData\\Local\\ASH');
});

test('registered stable home does not inspect or depend on the identity of legacy storage', () => {
  const stable = 'C:\\Users\\owner\\.ash-desktop', checked = [];
  const selected = selectRoot({ home: 'C:/Users/owner', knownLocalAppData: 'C:/Users/owner/AppData/Local',
    existsSync: markerSet([`${stable}/desktop-profile.json`, 'C:/Users/owner/AppData/Local/ASH/desktop-profile.json']),
    realpathSync: value => { checked.push(value); if (!value.toLowerCase().startsWith(stable.toLowerCase())) throw new Error('legacy identity must not be needed'); return value; } });
  assert.equal(selected, stable);
  assert.ok(checked.length >= 4);
});

test('fresh installations prefer stable home without treating a missing legacy directory as a workspace', () => {
  const events = [];
  assert.equal(selectProfileRoot({ home: 'C:/Users/owner', knownLocalAppData: 'C:/Users/owner/AppData/Local',
    existsSync: () => false, report: code => events.push(code) }), 'C:\\Users\\owner\\.ash-desktop');
  assert.deepEqual(events, ['profile_root_stable_home', 'profile_pointers_missing']);
});

async function fixture(t) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'ash-desktop-profile-'));
  t.after(async () => {
    const absolute = path.resolve(temporary);
    assert.equal(path.dirname(absolute).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.match(path.basename(absolute), /^ash-desktop-profile-/);
    await fs.rm(absolute, { recursive: true, force: true });
  });
  const root = path.join(temporary, 'ASH'), workspace = path.join(temporary, 'workspace');
  const personal = path.join(workspace, 'data', 'ash-personal');
  await fs.mkdir(personal, { recursive: true });
  await fs.mkdir(root);
  const profile = { version: 1, workingDirectory: workspace, environmentModule: path.join(personal, 'environment.mjs') };
  const database = path.join(personal, 'personal.db');
  const dbBytes = Buffer.alloc(100); dbBytes.write('SQLite format 3\0');
  await fs.writeFile(database, dbBytes);
  await fs.writeFile(profile.environmentModule, '// fixture only\n');
  await fs.writeFile(path.join(personal, 'profile.private.json'), '{}');
  const files = profilePaths(root);
  const options = { retryMs: 0, loadEnvironment: async () => ({ personalEnv: { DATABASE_URL: `file:${database.replaceAll('\\', '/')}`, SESSION_SECRET: 'test-only' } }) };
  const writePrimary = async (value = profile) => fs.writeFile(files.primary, JSON.stringify(value));
  const writeBackup = async (value = profile) => { await fs.mkdir(files.userData, { recursive: true }); await fs.writeFile(files.lastGood, JSON.stringify(value)); };
  return { root, workspace, profile, personal, database, dbBytes, files, options, writePrimary, writeBackup };
}

test('valid primary opens existing database and remembering is separate from resolution', windowsOnly, async t => {
  const f = await fixture(t); await f.writePrimary();
  const result = await resolveOwnerProfile(f.root, f.options);
  assert.deepEqual(result.profile, f.profile); assert.equal(result.recovered, false);
  await assert.rejects(fs.stat(f.files.lastGood), { code: 'ENOENT' });
  await rememberProfile(f.root, result.profile);
  assert.deepEqual(JSON.parse(await fs.readFile(f.files.lastGood, 'utf8')), f.profile);
  assert.deepEqual(await fs.readFile(f.database), f.dbBytes);
});
test('missing primary restores only the validated saved pointer and leaves User Data intact', windowsOnly, async t => {
  const f = await fixture(t); await f.writeBackup();
  const cookie = path.join(f.files.userData, 'session-marker'); await fs.writeFile(cookie, 'keep');
  const reports = [];
  const result = await resolveOwnerProfile(f.root, { ...f.options, report: code => reports.push(code) });
  assert.equal(result.recovered, true); assert.deepEqual(JSON.parse(await fs.readFile(f.files.primary, 'utf8')), f.profile);
  assert.equal(await fs.readFile(cookie, 'utf8'), 'keep');
  assert.deepEqual(reports, ['profile_restore_started', 'profile_restored']);
});
test('missing both pointers never guesses a workspace or creates owner data', windowsOnly, async t => {
  const f = await fixture(t);
  await assert.rejects(resolveOwnerProfile(f.root, f.options), { code: 'profile_missing' });
  assert.deepEqual(await fs.readdir(f.root), []);
});

test('malformed explicit stable registration fails without falling back to a valid legacy pointer', windowsOnly, async t => {
  const f = await fixture(t); await f.writePrimary();
  const home = path.join(f.workspace, 'synthetic-home'), stable = path.join(home, '.ash-desktop');
  await fs.mkdir(stable, { recursive: true });
  const badPointer = path.join(stable, 'desktop-profile.json');
  await fs.writeFile(badPointer, '{invalid stable pointer');
  const selected = selectRoot({ home, knownLocalAppData: path.dirname(f.root) });
  assert.equal(selected.toLowerCase(), (await fs.realpath(stable)).toLowerCase());
  await assert.rejects(resolveOwnerProfile(selected, f.options), { code: 'profile_invalid' });
  assert.equal(await fs.readFile(badPointer, 'utf8'), '{invalid stable pointer');
  assert.deepEqual((await resolveOwnerProfile(f.root, f.options)).profile, f.profile);
});
test('corrupt and oversized primary never silently fall back to last-good', windowsOnly, async t => {
  const f = await fixture(t); await f.writeBackup();
  for (const raw of ['{broken', ' '.repeat(16_385), JSON.stringify({ ...f.profile, version: 2 })]) {
    await fs.writeFile(f.files.primary, raw);
    await assert.rejects(resolveOwnerProfile(f.root, f.options), { code: 'profile_invalid' });
    assert.equal(await fs.readFile(f.files.primary, 'utf8'), raw);
  }
});
test('valid but unavailable primary does not switch to a stale backup', windowsOnly, async t => {
  const f = await fixture(t); await f.writeBackup();
  const current = { ...f.profile, environmentModule: path.join(f.workspace, 'missing.mjs') }; await f.writePrimary(current);
  await assert.rejects(resolveOwnerProfile(f.root, f.options), { code: 'workspace_unavailable' });
  assert.deepEqual(JSON.parse(await fs.readFile(f.files.primary, 'utf8')), current);
});
test('temporarily unavailable workspace is retried within a bound', windowsOnly, async t => {
  const f = await fixture(t); await f.writePrimary(); await fs.unlink(f.profile.environmentModule);
  let timer = setTimeout(() => fs.writeFile(f.profile.environmentModule, '// available').catch(() => {}), 35);
  t.after(() => clearTimeout(timer));
  const events = [];
  assert.equal((await resolveOwnerProfile(f.root, { ...f.options, retryMs: 250, retryIntervalMs: 10, report: code => events.push(code) })).recovered, false);
  assert.deepEqual(events, ['workspace_waiting', 'profile_primary_loaded']);
});
test('failed environment import retries with a fresh URL; quit cancels waiting', windowsOnly, async t => {
  const f = await fixture(t); await f.writePrimary(); const urls = [];
  await resolveOwnerProfile(f.root, { ...f.options, retryMs: 100, retryIntervalMs: 1, loadEnvironment: async (_file, url) => {
    urls.push(url); if (urls.length === 1) { const error = new Error('private missing path'); error.code = 'ENOENT'; throw error; }
    return f.options.loadEnvironment();
  } });
  assert.equal(urls.length, 2); assert.notEqual(urls[0], urls[1]);
  await assert.rejects(resolveOwnerProfile(f.root, { ...f.options, shouldStop: () => true }), { code: 'startup_cancelled' });
});
test('missing or empty database is never recreated by startup or restoration', windowsOnly, async t => {
  const f = await fixture(t); await f.writeBackup(); await fs.unlink(f.database);
  await assert.rejects(resolveOwnerProfile(f.root, f.options), { code: 'database_missing' });
  await assert.rejects(fs.stat(f.database), { code: 'ENOENT' });
  await assert.rejects(fs.stat(f.files.primary), { code: 'ENOENT' });
  await fs.writeFile(f.database, '');
  await assert.rejects(resolveOwnerProfile(f.root, f.options), { code: 'database_invalid' });
});
test('remembering refuses a profile that changed after startup and keeps earlier backup', windowsOnly, async t => {
  const f = await fixture(t); await f.writePrimary(); await f.writeBackup();
  await f.writePrimary({ ...f.profile, workingDirectory: 'D:\\explicitly-selected' });
  await assert.rejects(rememberProfile(f.root, f.profile), { code: 'profile_write_failed' });
  assert.deepEqual(JSON.parse(await fs.readFile(f.files.lastGood, 'utf8')), f.profile);
});
test('restore does not clobber a primary created concurrently during validation', windowsOnly, async t => {
  const f = await fixture(t); await f.writeBackup(); let once = true;
  await assert.rejects(resolveOwnerProfile(f.root, { ...f.options, loadEnvironment: async () => {
    if (once) { once = false; await fs.writeFile(f.files.primary, '{new explicit selection is malformed'); }
    return f.options.loadEnvironment();
  } }), { code: 'profile_invalid' });
  assert.equal(await fs.readFile(f.files.primary, 'utf8'), '{new explicit selection is malformed');
});
test('explicit reconnect validates exact selected database and preserves malformed original bytes', windowsOnly, async t => {
  const f = await fixture(t); const old = '{original malformed pointer'; await fs.writeFile(f.files.primary, old);
  await f.writeBackup();
  const result = await reconnectProfile(f.root, f.workspace, f.options);
  assert.deepEqual(result.profile, f.profile);
  const backup = (await fs.readdir(f.root)).find(name => /^desktop-profile\.recovery-/.test(name));
  assert.equal(await fs.readFile(path.join(f.root, backup), 'utf8'), old);
  assert.deepEqual(JSON.parse(await fs.readFile(f.files.lastGood, 'utf8')), f.profile);
  await assert.rejects(reconnectProfile(f.root, f.workspace, { ...f.options, loadEnvironment: async () => ({ personalEnv: { DATABASE_URL: 'file:D:/other/personal.db' } }) }), { code: 'profile_invalid' });
});
test('write failure leaves original pointer and last-good untouched', windowsOnly, async t => {
  const f = await fixture(t); const old = '{preserve all these bytes'; await fs.writeFile(f.files.primary, old); await f.writeBackup();
  const io = { ...fs, rename: async () => { const error = new Error('private path access denied'); error.code = 'EACCES'; throw error; } };
  await assert.rejects(reconnectProfile(f.root, f.workspace, { ...f.options, fs: io }), { code: 'profile_write_failed' });
  assert.equal(await fs.readFile(f.files.primary, 'utf8'), old);
  assert.deepEqual(JSON.parse(await fs.readFile(f.files.lastGood, 'utf8')), f.profile);
  assert.equal((await fs.readdir(f.root)).some(name => name.endsWith('.tmp') || name.endsWith('.lock')), false);
});
test('a lock file left by an older crashed version cannot permanently block explicit recovery', windowsOnly, async t => {
  const f = await fixture(t); await f.writePrimary(); const lock = path.join(f.root, '.desktop-profile.lock'); await fs.writeFile(lock, 'owned');
  assert.deepEqual((await reconnectProfile(f.root, f.workspace, f.options)).profile, f.profile);
  assert.equal(await fs.readFile(lock, 'utf8'), 'owned');
});
test('private import errors are reduced to fixed diagnostic codes', windowsOnly, async t => {
  const f = await fixture(t); await f.writePrimary();
  await assert.rejects(resolveOwnerProfile(f.root, { ...f.options, loadEnvironment: async () => { throw new Error('secret path and credential'); } }), error => {
    assert.equal(error.message, 'environment_invalid'); assert.equal(error.code, 'environment_invalid'); assert.equal(error.cause, undefined); return true;
  });
});
test('junctions into OneDrive are rejected before environment execution or database use', windowsOnly, async t => {
  const f = await fixture(t); await f.writePrimary();
  for (const target of [f.workspace, f.profile.environmentModule, f.database]) {
    let calls = 0;
    const io = { ...fs, realpath: async value => value === target ? 'C:\\Users\\owner\\OneDrive\\private' : fs.realpath(value) };
    await assert.rejects(resolveOwnerProfile(f.root, { ...f.options, fs: io, loadEnvironment: async () => { calls++; return f.options.loadEnvironment(); } }),
      { code: target === f.database ? 'database_invalid' : 'profile_invalid' });
    assert.equal(calls, target === f.database ? 1 : 0);
  }
});
test('a redirected User Data directory cannot receive the last-good pointer', windowsOnly, async t => {
  const f = await fixture(t); await f.writePrimary(); await fs.mkdir(f.files.userData);
  const io = { ...fs, realpath: async value => value === f.files.userData ? 'C:\\Users\\owner\\OneDrive\\User Data' : fs.realpath(value) };
  await assert.rejects(rememberProfile(f.root, f.profile, { fs: io }), { code: 'profile_write_failed' });
  await assert.rejects(fs.stat(f.files.lastGood), { code: 'ENOENT' });
});
test('storage-root selection rejects redirected root, session and pointer targets before returning a write root', () => {
  const root = 'C:\\Users\\owner\\AppData\\Local\\ASH', files = profilePaths(root);
  for (const target of [root, files.userData, files.primary, files.lastGood]) {
    const realpathSync = value => value === target ? 'C:\\Users\\owner\\OneDrive\\redirected' : value;
    assert.throws(() => checkStorageRootSync(root, { realpathSync }), error => error.code === 'profile_root_unavailable' && error.root === undefined);
    assert.throws(() => selectRoot({ knownLocalAppData: path.win32.dirname(root), existsSync: () => true, realpathSync }),
      error => error.code === 'profile_root_unavailable' && error.root === undefined);
  }
});
test('storage-root safety checks existing ancestors of not-yet-created destinations', () => {
  const root = 'C:\\Users\\owner\\AppData\\Local\\ASH';
  const realpathSync = value => {
    if (value === 'C:\\Users\\owner\\AppData\\Local') return 'C:\\Users\\owner\\OneDrive\\Local';
    const error = new Error('absent'); error.code = 'ENOENT'; throw error;
  };
  assert.throws(() => checkStorageRootSync(root, { realpathSync }), error => error.code === 'profile_root_unavailable' && error.root === undefined);
});

test('storage identity rejects per-file package redirection even when the requested root is visible', () => {
  const root = 'C:\\Users\\owner\\AppData\\Local\\ASH', files = profilePaths(root);
  for (const target of [files.userData, files.primary, files.lastGood]) {
    const realpathSync = value => value === target ? `C:\\Users\\owner\\AppData\\Local\\Packages\\Synthetic\\LocalCache\\Local\\ASH\\${path.win32.relative(root, value)}` : value;
    assert.throws(() => checkStorageRootSync(root, { realpathSync }), { code: 'profile_root_conflict' });
  }
});

test('storage identity uses native realpath by default rather than the merged ordinary path', () => {
  const syncFs = require('node:fs'), originalNative = syncFs.realpathSync.native;
  const root = 'C:\\Users\\owner\\.ash-desktop', files = profilePaths(root);
  let called = 0;
  try {
    syncFs.realpathSync.native = value => { called++; return value === files.primary ? 'C:\\package-cache\\desktop-profile.json' : value; };
    assert.throws(() => checkStorageRootSync(root), { code: 'profile_root_conflict' });
    assert.ok(called >= 3);
  } finally { syncFs.realpathSync.native = originalNative; }
});

test('a consistent physical root is retained and absent destinations resolve through that root', () => {
  const root = 'C:\\logical\\ASH', physical = 'D:\\physical\\ASH';
  const realpathSync = value => {
    if (value === root) return physical;
    const error = new Error('absent'); error.code = 'ENOENT'; throw error;
  };
  assert.equal(checkStorageRootSync(root, { realpathSync }), physical);
});
test('read-only database validation must pass before primary recovery or explicit reconnection writes', windowsOnly, async t => {
  const f = await fixture(t); await f.writeBackup(); let called = 0;
  const options = { ...f.options, validateDatabase: async database => { called++; assert.equal(database, f.database); throw new Error('unrelated owner schema'); } };
  await assert.rejects(resolveOwnerProfile(f.root, options), { code: 'database_invalid' });
  await assert.rejects(fs.stat(f.files.primary), { code: 'ENOENT' });
  await f.writePrimary(); const original = await fs.readFile(f.files.primary, 'utf8');
  await assert.rejects(reconnectProfile(f.root, f.workspace, options), { code: 'database_invalid' });
  assert.equal(await fs.readFile(f.files.primary, 'utf8'), original);
  assert.equal((await fs.readdir(f.root)).some(name => name.startsWith('desktop-profile.recovery-')), false);
  assert.equal(called, 2);
  assert.deepEqual(await fs.readFile(f.database), f.dbBytes);
});
