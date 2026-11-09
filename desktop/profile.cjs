'use strict';

// The installed shell owns these two small pointers. Owner data stays in its
// existing workspace; neither startup nor recovery creates a database.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { randomUUID } = require('node:crypto');
const { validateProfile, backendEnvironment } = require('./policy.cjs');
const LIMIT = 16_384;
const TRANSIENT = new Set(['ENOENT', 'ENOTDIR', 'EBUSY', 'EACCES', 'EPERM', 'ERR_MODULE_NOT_FOUND']);
const DIAGNOSTICS = new Set(['profile_primary_loaded', 'profile_restore_started', 'profile_restored', 'workspace_waiting',
  'profile_backup_saved', 'profile_backup_failed', 'profile_reconnected',
  'profile_root_stable_home', 'profile_root_known_folder', 'profile_root_home_fallback', 'profile_root_environment', 'profile_root_roaming',
  'profile_pointers_both', 'profile_pointers_primary_only', 'profile_pointers_last_good_only', 'profile_pointers_missing']);

function fail(code) { const error = new Error(code); error.code = code; return error; }
function localPath(value) {
  return typeof value === 'string' && /^[a-z]:[\\/]/i.test(value) && value.length < 4096
    && !/[\u0000-\u001f\u007f]/.test(value) && !value.slice(2).includes(':');
}
function safePath(value) { return localPath(value) && !path.win32.normalize(value).split(/[\\/]/).some(part => /^onedrive(?:$|[ -])/i.test(part)); }
function samePath(a, b) { return path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase(); }
function profilePaths(root) {
  if (!safePath(root)) throw fail('profile_root_unavailable');
  return { primary: path.win32.join(root, 'desktop-profile.json'), userData: path.win32.join(root, 'User Data'),
    lastGood: path.win32.join(root, 'User Data', 'desktop-profile.last-good.json') };
}

function checkStorageRootSync(root, { realpathSync = fs.realpathSync.native } = {}) {
  const files = profilePaths(root);
  // Native identity matters: ordinary realpathSync can report a requested path
  // while Windows package virtualization opens a file elsewhere. Resolve missing
  // destinations through their nearest existing ancestor without creating them.
  function nativeDestination(target) {
    let ancestor = path.win32.normalize(target);
    while (true) {
      try {
        const physical = realpathSync(ancestor);
        if (!safePath(physical)) throw fail('profile_root_unavailable');
        return path.win32.resolve(physical, path.win32.relative(ancestor, target));
      } catch (error) {
        if (error.code !== 'ENOENT') throw fail('profile_root_unavailable');
        const parent = path.win32.dirname(ancestor);
        if (parent === ancestor) throw fail('profile_root_unavailable');
        ancestor = parent;
      }
    }
  }
  const physicalRoot = nativeDestination(root);
  // All pointers and browser state must belong to the same physical root. A
  // merged package view can expose the root normally but redirect individual
  // files to LocalCache; accepting it recreates launch-dependent workspaces.
  for (const target of [files.userData, files.primary, files.lastGood]) {
    const physical = nativeDestination(target);
    const expected = path.win32.join(physicalRoot, path.win32.relative(root, target));
    if (!samePath(physical, expected)) throw fail('profile_root_conflict');
  }
  return path.win32.normalize(physicalRoot);
}

function selectProfileRoot({ knownLocalAppData, environmentLocalAppData, home, roamingAppData, existsSync = fs.existsSync, realpathSync = fs.realpathSync.native, report: onReport } = {}) {
  // Electron's OS-derived home is the canonical fallback if the Windows query
  // fails. A stale inherited LOCALAPPDATA must not displace that established session.
  const bases = [[knownLocalAppData, 'known_folder'], [safePath(home) ? path.win32.join(home, 'AppData', 'Local') : null, 'home_fallback'],
    [environmentLocalAppData, 'environment'], [roamingAppData, 'roaming']];
  const candidates = [];
  for (const [base, source] of bases) if (safePath(base)) {
    const candidate = path.win32.join(base, 'ASH');
    if (!candidates.some(value => samePath(value.root, candidate))) candidates.push({ root: candidate, source });
  }
  const stable = safePath(home) ? { root: path.win32.join(home, '.ash-desktop'), source: 'stable_home' } : null;
  if (!candidates.length && !stable) throw fail('profile_root_unavailable');
  const registered = root => {
    const files = profilePaths(root);
    return [files.primary, files.lastGood].some(file => existsSync(file));
  };
  const established = root => {
    const files = profilePaths(root);
    return [files.primary, files.lastGood, files.userData].some(file => existsSync(file));
  };
  // An explicit stable registration wins across packaged/unpackaged launches.
  // Pointer contents are validated by resolveOwnerProfile; a malformed explicit
  // registration must fail there, never silently fall back to a different owner.
  let selected;
  if (stable && registered(stable.root)) selected = stable;
  else {
    // Preserve existing legacy workspaces. A cache-only stable directory must
    // not steal one; fresh installations use the nonvirtualized home location.
    const preferred = candidates[0];
    const alternatives = preferred && established(preferred.root) ? [] : candidates.slice(1).filter(candidate => established(candidate.root));
    if (alternatives.length > 1) throw fail('profile_root_conflict');
    selected = (preferred && established(preferred.root) ? preferred : alternatives[0]) || stable || preferred;
  }
  const root = checkStorageRootSync(selected.root, { realpathSync });
  // These are presence snapshots, not proof that a pointer is valid. No paths,
  // Windows user names or pointer contents enter the diagnostic callback.
  const files = profilePaths(root), primary = existsSync(files.primary), lastGood = existsSync(files.lastGood);
  report({ report: onReport }, `profile_root_${selected.source}`);
  report({ report: onReport }, primary ? (lastGood ? 'profile_pointers_both' : 'profile_pointers_primary_only')
    : (lastGood ? 'profile_pointers_last_good_only' : 'profile_pointers_missing'));
  return root;
}

function report(options, code) { if (DIAGNOSTICS.has(code)) { try { options.report?.(code); } catch { /* Diagnostics cannot alter startup. */ } } }
function ioFor(options) { return options.fs || fsp; }
async function readProfile(file, io = fsp) {
  let handle;
  try {
    handle = await io.open(file, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > LIMIT) throw fail('profile_invalid');
    const buffer = Buffer.alloc(LIMIT + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > LIMIT) throw fail('profile_invalid');
    return validateProfile(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead))));
  } catch (error) {
    if (error.code === 'ENOENT') throw fail('profile_missing');
    throw fail('profile_invalid');
  } finally { await handle?.close(); }
}

async function writableRoot(root, io) {
  profilePaths(root);
  // Also reject a local-looking junction whose existing parent lives in OneDrive.
  let ancestor = path.win32.normalize(root);
  while (true) {
    try {
      if (!safePath(await io.realpath(ancestor))) throw fail('profile_root_unavailable');
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') throw fail('profile_root_unavailable');
      const parent = path.win32.dirname(ancestor);
      if (parent === ancestor) throw fail('profile_root_unavailable');
      ancestor = parent;
    }
  }
}

function databasePath(value) {
  if (typeof value !== 'string' || !value.startsWith('file:') || /[?#\u0000]/.test(value)) throw fail('profile_invalid');
  let result;
  try { result = value.startsWith('file:///') ? fileURLToPath(value) : value.slice(5); }
  catch { throw fail('profile_invalid'); }
  if (!safePath(result) || result.includes('%')) throw fail('profile_invalid');
  return path.win32.normalize(result);
}

async function requireFile(file, io) {
  const stat = await io.stat(file);
  if (!stat.isFile()) throw fail('profile_invalid');
}

async function requireSafeTarget(file, io) {
  if (!safePath(await io.realpath(file))) throw fail('profile_invalid');
}

async function validateWorkspace(profile, options = {}) {
  const io = ioFor(options);
  profile = validateProfile(profile);
  if (!safePath(profile.workingDirectory) || !safePath(profile.environmentModule)) throw fail('profile_invalid');
  const work = await io.stat(profile.workingDirectory);
  if (!work.isDirectory()) throw fail('profile_invalid');
  await requireFile(profile.environmentModule, io);
  await requireSafeTarget(profile.workingDirectory, io);
  await requireSafeTarget(profile.environmentModule, io);
  // Failed dynamic imports are cached by Node. A fresh URL permits recovery
  // when a temporarily unavailable drive comes back during this startup.
  const url = pathToFileURL(profile.environmentModule);
  url.searchParams.set('ashStartup', randomUUID());
  let imported;
  try { imported = options.loadEnvironment ? await options.loadEnvironment(profile.environmentModule, url.href) : await import(url.href); }
  catch (error) { if (TRANSIENT.has(error.code)) throw error; throw fail('environment_invalid'); }
  const personalEnv = imported?.personalEnv;
  try { backendEnvironment(personalEnv, '0'.repeat(64)); }
  catch { throw fail('environment_invalid'); }
  const database = databasePath(personalEnv?.DATABASE_URL);
  if (options.expectedDatabase && !samePath(database, options.expectedDatabase)) throw fail('profile_invalid');
  try { await requireFile(database, io); await requireSafeTarget(database, io); }
  catch (error) {
    if (error.code === 'ENOENT') { error.failureCode = 'database_missing'; throw error; }
    if (error.code === 'profile_invalid') throw fail('database_invalid');
    throw error;
  }
  // Reject empty/non-SQLite files before the shell's read-only owner/schema probe.
  const handle = await io.open(database, 'r');
  try {
    const header = Buffer.alloc(16);
    const { bytesRead } = await handle.read(header, 0, 16, 0);
    if (bytesRead !== 16 || !header.equals(Buffer.from('SQLite format 3\0'))) throw fail('database_invalid');
  } finally { await handle.close(); }
  if (options.validateDatabase) {
    try { if (await options.validateDatabase(database) === false) throw fail('database_invalid'); }
    catch { throw fail('database_invalid'); }
  }
  return { profile, personalEnv };
}

async function validateWithRetry(profile, options) {
  const duration = Number.isFinite(options.retryMs) ? Math.max(0, Math.min(options.retryMs, 15_000)) : 12_000;
  const interval = Number.isFinite(options.retryIntervalMs) ? Math.max(1, options.retryIntervalMs) : 500;
  const deadline = Date.now() + duration;
  let reported = false;
  while (true) {
    if (options.shouldStop?.()) throw fail('startup_cancelled');
    try { return await validateWorkspace(profile, options); }
    catch (error) {
      if (['profile_invalid', 'database_invalid', 'environment_invalid'].includes(error.code)) throw fail(error.code);
      if (!TRANSIENT.has(error.code)) throw fail('profile_invalid');
      if (Date.now() >= deadline) throw fail(error.failureCode === 'database_missing' ? 'database_missing' : 'workspace_unavailable');
      if (!reported) { report(options, 'workspace_waiting'); reported = true; }
      await new Promise(resolve => setTimeout(resolve, Math.min(interval, Math.max(1, deadline - Date.now()))));
    }
  }
}

function encoded(profile) { return JSON.stringify(validateProfile(profile), null, 2) + '\n'; }
async function atomicPointer(root, destination, profile, options = {}, noClobber = false) {
  const io = ioFor(options);
  await writableRoot(root, io);
  await writableRoot(path.win32.dirname(destination), io);
  await io.mkdir(path.win32.dirname(destination), { recursive: true });
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    const handle = await io.open(temporary, 'wx', 0o600);
    try { await handle.writeFile(encoded(profile), 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    if (noClobber) await io.link(temporary, destination);
    else await io.rename(temporary, destination);
  } finally { await io.unlink(temporary).catch(() => {}); }
}

async function resolveOwnerProfile(root, options = {}) {
  const io = ioFor(options), files = profilePaths(root);
  let profile;
  try { profile = await readProfile(files.primary, io); }
  catch (error) {
    if (error.code !== 'profile_missing') throw error;
    let lastGood;
    try { lastGood = await readProfile(files.lastGood, io); }
    catch (backupError) { throw fail(backupError.code === 'profile_missing' ? 'profile_missing' : 'profile_invalid'); }
    report(options, 'profile_restore_started');
    const result = await validateWithRetry(lastGood, options);
    if (options.shouldStop?.()) throw fail('startup_cancelled');
    try { await atomicPointer(root, files.primary, lastGood, options, true); }
    catch (writeError) {
      // An explicit reconnect may have installed a primary during validation.
      // Honor it rather than overwriting it with a stale remembered workspace.
      if (writeError.code === 'EEXIST') return resolveOwnerProfile(root, options);
      throw fail('profile_write_failed');
    }
    report(options, 'profile_restored');
    return { ...result, recovered: true };
  }
  const result = await validateWithRetry(profile, options);
  report(options, 'profile_primary_loaded');
  return { ...result, recovered: false };
}

async function rememberProfile(root, profile, options = {}) {
  // Caller invokes this only after the backend proved readiness for this profile.
  const io = ioFor(options), files = profilePaths(root);
  try {
    const current = await readProfile(files.primary, io);
    if (encoded(current) !== encoded(profile)) throw fail('profile_changed');
    await atomicPointer(root, files.lastGood, profile, options);
    report(options, 'profile_backup_saved');
  } catch { report(options, 'profile_backup_failed'); throw fail('profile_write_failed'); }
}

async function reconnectProfile(root, workspace, options = {}) {
  const io = ioFor(options), files = profilePaths(root);
  await writableRoot(root, io);
  if (!safePath(workspace)) throw fail('profile_invalid');
  const personal = path.win32.join(workspace, 'data', 'ash-personal');
  const profile = validateProfile({ version: 1, workingDirectory: workspace, environmentModule: path.win32.join(personal, 'environment.mjs') });
  // Require the original owner credential file as well as the existing database.
  // Its contents are never copied into the desktop pointers or diagnostics.
  try { await requireFile(path.win32.join(personal, 'profile.private.json'), io); }
  catch (error) { throw fail(TRANSIENT.has(error.code) ? 'workspace_unavailable' : 'profile_invalid'); }
  const result = await validateWithRetry(profile, { ...options, expectedDatabase: path.win32.join(personal, 'personal.db') });
  await io.mkdir(root, { recursive: true });
  try {
    const backup = path.win32.join(root, `desktop-profile.recovery-${randomUUID()}.json`);
    try { await io.copyFile(files.primary, backup, fs.constants.COPYFILE_EXCL); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await atomicPointer(root, files.primary, profile, options);
  } catch { throw fail('profile_write_failed'); }
  report(options, 'profile_reconnected');
  return { ...result, recovered: false };
}

module.exports = { selectProfileRoot, checkStorageRootSync, profilePaths, resolveOwnerProfile, rememberProfile, reconnectProfile };
