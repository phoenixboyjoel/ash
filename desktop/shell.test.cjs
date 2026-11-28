'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { fork, spawn, execFileSync } = require('node:child_process');
const { navigationKind, organizerExportAllowed, exportDialogOptions, validateProfile, desktopRequestHeaders, backendEnvironment, portAvailable, probeReadiness, errorMessage, safeLogEvent, loginItemEnabled } = require('./policy.cjs');
const TOKEN = 'a'.repeat(64);
const profile = { version: 1, environmentModule: 'Q:/Projects/ash/data/environment.mjs', workingDirectory: 'Q:/Projects/ash' };
async function removeFixture(directory) {
  const resolved = path.resolve(directory);
  assert.equal(path.dirname(resolved).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
  assert.ok(/^ash-desktop-(?:lifecycle|no-parent|shell)-/.test(path.basename(resolved)));
  await fs.rm(resolved, { recursive: true, force: true });
}

test('trusted same-origin routes remain inside the app', () => {
  for (const url of ['http://127.0.0.1:3048/daybook', 'http://127.0.0.1:3048/login?returnTo=%2Fdaybook', 'http://127.0.0.1:3048/#today']) assert.equal(navigationKind(url), 'internal');
});
test('external web links and exact original Codex chats are allowed outside the renderer', () => {
  for (const url of ['https://chatgpt.com/c/12345678-1234-1234-1234-123456789abc', 'https://example.com/docs?q=ash', 'http://example.com/', 'codex://threads/12345678-1234-1234-1234-123456789abc']) assert.equal(navigationKind(url), 'external');
});
test('privileged protocols, userinfo, control characters and malformed Codex links are rejected', () => {
  for (const url of ['file:///C:/Windows/system.ini', 'javascript:alert(1)', 'data:text/html,hello', 'shell:AppsFolder', 'ms-settings:privacy', 'https://user:secret@example.com', 'https://example.com/\nfoo', 'https://example.com/%0afoo', 'https://example.com/\\foo', 'codex://threads/12345678-1234-1234-1234-123456789abc?prompt=go', 'codex://threads/not-a-chat', 'codex://review?pr=x', 'http://127.0.0.1:9999', 'https://localhost/', 'http://127.1:3048/', 'http://localhost:3048/', 'https://example.com/%5cpath']) assert.equal(navigationKind(url), 'blocked', url);
});
test('desktop profile is explicit, bounded and limited to local absolute paths', () => {
  assert.equal(validateProfile(profile).environmentModule, 'Q:\\Projects\\ash\\data\\environment.mjs');
  for (const value of [{ ...profile, version: 2 }, { ...profile, password: 'not permitted' }, { ...profile, environmentModule: '../env.mjs' }, { ...profile, workingDirectory: '\\\\server\\share' }, { ...profile, environmentModule: 'https://example.com/env.mjs' }, { ...profile, environmentModule: 'Q:/x.mjs:stream' }, { ...profile, environmentModule: 'Q:/env.js' }]) assert.throws(() => validateProfile(value), /profile_invalid/);
});

test('JSON exports require the trusted initiator, a user gesture and an unredirected organizer Blob', () => {
  const url = 'blob:http://127.0.0.1:3048/12345678-1234-1234-1234-123456789abc';
  const valid = { initiatorOrigin: 'http://127.0.0.1:3048', pageUrl: 'http://127.0.0.1:3048/settings',
    url, urlChain: [url], mimeType: 'application/json', filename: 'daybook-2026-10-22.json', hasUserGesture: true };
  assert.equal(organizerExportAllowed(valid), true);
  for (const patch of [{initiatorOrigin:'https://example.com'}, {pageUrl:'https://example.com'}, {hasUserGesture:false},
    {url:'https://example.com/file.json'}, {url:'blob:http://127.0.0.1:9999/12345678-1234-1234-1234-123456789abc'},
    {url:url+'?x=1'}, {urlChain:[url,'https://example.com']}, {urlChain:[]}, {mimeType:'application/octet-stream'},
    {filename:'daybook-2026-10-22.json.exe'}, {filename:'../daybook-2026-10-22.json'}, {filename:'private.json'}]) {
    assert.equal(organizerExportAllowed({...valid,...patch}), false);
  }
});

test('export dialog defaults are local, bounded JSON paths outside OneDrive', () => {
  const filename = 'daybook-2026-10-22.json', local = 'C:/Users/owner/AppData/Local/ASH';
  const options = exportDialogOptions(filename,'C:/Users/owner/Downloads',local);
  assert.equal(options.defaultPath,'C:\\Users\\owner\\Downloads\\daybook-2026-10-22.json');
  assert.deepEqual(options.filters,[{name:'Organizer JSON',extensions:['json']}]);
  assert.ok(options.properties.includes('showOverwriteConfirmation'));
  for (const downloads of ['C:/Users/owner/OneDrive/Downloads','C:/Users/owner/OneDrive - Studio/Downloads','\\\\server\\share','../Downloads']) {
    assert.equal(exportDialogOptions(filename,downloads,local).defaultPath,'C:\\Users\\owner\\AppData\\Local\\ASH\\daybook-2026-10-22.json');
  }
  assert.throws(()=>exportDialogOptions('../owner.json','C:/Downloads',local));
  assert.throws(()=>exportDialogOptions(filename,'C:/OneDrive/Downloads','C:/OneDrive/ASH'));
});
test('runtime environment preserves owner values but fixes local routing and strips injection switches', () => {
  const source = { DATABASE_URL: 'file:Q:/private/ash.sqlite', SESSION_SECRET: 'private-secret-value', PATH: 'C:/bin', NODE_OPTIONS: '--require unwanted.js', NODE_PATH: 'C:/elsewhere', NEXT_MANUAL_SIG_HANDLE: '1', NODE_TLS_REJECT_UNAUTHORIZED: '0', APP_URL: 'https://example.com', PORT: '8888' };
  const result = backendEnvironment(source, TOKEN);
  assert.equal(result.DATABASE_URL, source.DATABASE_URL); assert.equal(result.SESSION_SECRET, source.SESSION_SECRET); assert.equal(result.PATH, source.PATH);
  assert.equal(result.APP_URL, 'http://127.0.0.1:3048'); assert.equal(result.PORT, '3048'); assert.equal(result.HOSTNAME, '127.0.0.1'); assert.equal(result.NODE_ENV, 'production'); assert.equal(result.ASH_DESKTOP_RUNTIME, '1');
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'NEXT_MANUAL_SIG_HANDLE', 'NODE_TLS_REJECT_UNAUTHORIZED']) assert.equal(result[key], undefined);
  assert.throws(() => backendEnvironment(source, 'short'), /profile_invalid/);
  assert.throws(() => backendEnvironment({ a: 'bad\0value' }, TOKEN), /profile_invalid/);
  assert.equal(backendEnvironment({ VERCEL: '1' }, TOKEN).VERCEL, '1', 'hosted marker must remain for backend rejection');
});
test('port preflight detects an occupied listener without communicating or closing it', async () => {
  let connections = 0;
  const server = net.createServer(() => connections++);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try { assert.equal(await portAvailable('127.0.0.1', port), false); assert.equal(connections, 0); }
  finally { await new Promise(resolve => server.close(resolve)); }
  assert.equal(await portAvailable('127.0.0.1', port), true);
});
test('desktop access is added only to the owned main frame API request and stripped from all other destinations', () => {
  const mainFrame = { url: 'http://127.0.0.1:3048/daybook' };
  const context = { token: 'b'.repeat(64), webContentsId: 51, mainFrame, ready: true };
  const request = { url: 'http://127.0.0.1:3048/api/daybook/home', webContentsId: 51, frame: mainFrame,
    initiatorOrigin: 'http://127.0.0.1:3048', resourceType: 'xhr', requestHeaders: { Accept: 'application/json', 'X-ASH-Desktop-Access': 'renderer-supplied' } };
  assert.deepEqual(desktopRequestHeaders(request, context), { Accept: 'application/json', 'x-ash-desktop-access': context.token });
  for (const patch of [{ url: 'https://example.com/api/home' }, { url: 'http://127.0.0.1:9999/api/home' },
    { url: 'http://127.0.0.1:3048/api/../daybook' }, { url: 'http://user:secret@127.0.0.1:3048/api/home' },
    { webContentsId: 52 }, { frame: null }, { frame: { url: mainFrame.url } },
    { initiatorOrigin: 'https://example.com' }, { initiatorOrigin: undefined }, { resourceType: 'mainFrame' },
    { resourceType: 'image' }, { requestHeaders: { Origin: 'https://example.com', 'x-ash-desktop-access': context.token } },
    { requestHeaders: { 'Sec-Fetch-Site': 'cross-site', 'x-ash-desktop-access': context.token } }]) {
    assert.ok(!Object.keys(desktopRequestHeaders({ ...request, ...patch }, context)).some(key => key.toLowerCase() === 'x-ash-desktop-access'));
  }
  for (const patch of [{ ready: false }, { token: null }, { token: 'short' }, { webContentsId: undefined }]) {
    assert.equal(desktopRequestHeaders(request, { ...context, ...patch })['x-ash-desktop-access'], undefined);
  }
  mainFrame.url = 'https://example.com';
  assert.equal(desktopRequestHeaders(request, context)['x-ash-desktop-access'], undefined);
});
test('desktop record access rotates independently from readiness and cannot be inherited from saved environment', () => {
  assert.equal(backendEnvironment({ ASH_DESKTOP_ACCESS_TOKEN: 'old' }, TOKEN).ASH_DESKTOP_ACCESS_TOKEN, undefined);
  assert.equal(backendEnvironment({ ASH_DESKTOP_ACCESS_TOKEN: 'old' }, TOKEN, 'b'.repeat(64)).ASH_DESKTOP_ACCESS_TOKEN, 'b'.repeat(64));
  for (const invalid of [TOKEN, 'short', null, 'g'.repeat(64)]) assert.throws(() => backendEnvironment({}, TOKEN, invalid), /profile_invalid/);
});
test('readiness accepts only the launched backend identity and no redirects or oversized body', async () => {
  let mode = 'valid'; let observedToken;
  const server = http.createServer((req, res) => {
    observedToken = req.headers['x-ash-desktop-token'];
    if (mode === 'redirect') { res.writeHead(302, { Location: 'https://example.com' }); res.end(); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(mode === 'large' ? ' '.repeat(2100) : JSON.stringify({ ready: true, app: 'ash-desktop', launchToken: mode === 'valid' ? TOKEN : 'wrong' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal(await probeReadiness(TOKEN, origin), true); assert.equal(observedToken, TOKEN);
    for (mode of ['wrong', 'redirect', 'large']) assert.equal(await probeReadiness(TOKEN, origin), false);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
test('errors and logs never include arbitrary paths, credentials or exception details', () => {
  const secret = 'Q:/private/key?token=never-show-me';
  assert.ok(!errorMessage(secret).includes(secret));
  const event = safeLogEvent(secret, secret);
  assert.ok(!event.includes(secret)); assert.equal(JSON.parse(event).event, 'failed');
  assert.equal(JSON.parse(safeLogEvent('failed', 'port_in_use')).code, 'port_in_use');
  for (const code of ['profile_os_query_succeeded', 'profile_os_query_failed', 'profile_os_query_unavailable',
    'profile_root_known_folder', 'profile_root_home_fallback', 'profile_root_environment', 'profile_root_roaming',
    'profile_pointers_both', 'profile_pointers_primary_only', 'profile_pointers_last_good_only', 'profile_pointers_missing']) {
    assert.equal(JSON.parse(safeLogEvent('profile', code)).code, code);
    assert.equal(JSON.parse(safeLogEvent('profile', `${code}:${secret}`)).code, undefined);
  }
});

test('owned backend stops on an explicit quit and on parent IPC disconnect', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ash-desktop-lifecycle-'));
  const entry = path.join(directory, 'server.js');
  await fs.writeFile(entry, "process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000);process.send({ready:true});", 'utf8');
  try {
    for (const disconnect of [false, true]) {
      const child = fork(path.join(__dirname, 'backend.cjs'), [entry], { execPath: process.execPath,
        env: backendEnvironment({ USERPROFILE: directory, HOME: directory }, TOKEN), stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
      const timer = setTimeout(() => child.kill(), 5000);
      try {
        await new Promise((resolve, reject) => { child.once('message', resolve); child.once('error', reject); child.once('exit', code => reject(new Error(`Early fixture exit ${code}`))); });
        const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
        if (disconnect) child.disconnect(); else child.send({ type: 'ash-desktop-shutdown' });
        assert.deepEqual(await exited, { code: 0, signal: null });
      } finally { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) child.kill(); }
    }
  } finally { await removeFixture(directory); }
});

test('a backend launched without its owning IPC channel refuses to start', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ash-desktop-no-parent-'));
  const entry = path.join(directory, 'server.js'), marker = path.join(directory, 'unexpected');
  await fs.writeFile(entry, `require('node:fs').writeFileSync(${JSON.stringify(marker)},'unexpected');`, 'utf8');
  try {
    const child = spawn(process.execPath, [path.join(__dirname, 'backend.cjs'), entry], {
      env: backendEnvironment({ USERPROFILE: directory, HOME: directory }, TOKEN), stdio: 'ignore', windowsHide: true });
    const code = await new Promise(resolve => child.once('exit', resolve));
    assert.equal(code, 1); await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
  } finally { await removeFixture(directory); }
});

// Execute the real entry point with Electron/OS boundaries replaced. This exercises
// launch timing, window visibility, menu callbacks and ownership without changing
// the developer's real login items or starting another personal backend.
// Reproduce the Windows Electron 45 behavior relevant to these fixtures:
// openAtLogin uses the AUMID-named Run entry and full path/args equality, while
// launchItems.args omits --switches. The old mock returned the setter's args
// unchanged and incorrectly hid the real read-back failure.
function electron45LoginSettings(registration, appId, query) {
  if (!registration?.openAtLogin) return { openAtLogin: false, executableWillLaunchAtLogin: false, launchItems: [] };
  return {
    openAtLogin: registration.name === appId && registration.path === query.path
      && JSON.stringify(registration.args) === JSON.stringify(query.args),
    executableWillLaunchAtLogin: registration.enabled === true,
    launchItems: [{ name: registration.name, path: registration.path,
      args: registration.args.filter(arg => !arg.startsWith('--')), scope: 'user', enabled: registration.enabled }],
  };
}

test('Electron 45 read-back checks the named full command while launch item args omit switches', () => {
  const executable = 'C:\\Users\\owner\\AppData\\Local\\Programs\\ash-desktop\\ASH.exe';
  const appId = 'com.phoenixfeather.ash';
  const query = { path: executable, args: ['--background'] };
  const registration = { ...query, name: appId, openAtLogin: true, enabled: true };
  const correct = electron45LoginSettings(registration, appId, query);
  assert.deepEqual(correct.launchItems[0].args, []);
  assert.equal(loginItemEnabled(correct, executable), true);
  const oldCustomName = electron45LoginSettings({ ...registration, name: 'ASH' }, appId, query);
  assert.equal(oldCustomName.openAtLogin, false);
  assert.equal(oldCustomName.executableWillLaunchAtLogin, true);
  assert.equal(loginItemEnabled(oldCustomName, executable), false);
  for (const args of [[], ['--background', '--unexpected'], ['--different'], ['--background', 'unexpected']]) {
    const mismatch = electron45LoginSettings({ ...registration, args }, appId, query);
    assert.equal(mismatch.openAtLogin, false);
    assert.equal(loginItemEnabled(mismatch, executable), false, 'same executable is insufficient when the registered command differs');
  }
});

async function desktopHarness(options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ash-desktop-shell-'));
  const environmentModule = path.join(directory, 'environment.mjs');
  await fs.writeFile(environmentModule, 'export const personalEnv = {};', 'utf8');
  const executable = 'C:\\Users\\owner\\AppData\\Local\\Programs\\ash-desktop\\ASH.exe';
  const events = [], registrations = [], queries = [], windows = [], trays = [], dialogs = [], children = [], savedProfiles = [], reconnects = [], selectedPaths = {}, databaseProbes = [];
  let reconnected = false;
  let applicationMenu;
  const loginSettings = options.loginSettings || { openAtLogin: false, launchItems: [] };
  let registration, appModelId;
  const app = new EventEmitter();
  Object.assign(app, { isPackaged: options.packaged !== false, getPath: () => directory,
    setName() {}, setAppUserModelId: value => { appModelId = value; }, setPath: (name, value) => { selectedPaths[name] = value; }, enableSandbox() {},
    requestSingleInstanceLock: data => { app.lockData = data; return true; },
    whenReady: () => Promise.resolve(),
    getLoginItemSettings: query => {
      queries.push(query);
      if (options.readBackThrows && registrations.length > 0) throw new Error('fixture registry read failure');
      return registration ? electron45LoginSettings(registration, appModelId, query) : loginSettings;
    },
    setLoginItemSettings: setting => {
      registrations.push(setting);
      if (!options.rejectRegistration) registration = setting;
    },
    quit() { app.emit('before-quit', { preventDefault() {} }); },
  });
  class FakeWindow extends EventEmitter {
    constructor(settings) {
      super(); this.settings = settings; this.shown = 0; this.focused = 0; this.hidden = 0; this.visible = false;
      this.destroyed = false;
      this.webContents = new EventEmitter();
      Object.assign(this.webContents, { id: 51, mainFrame: { url: 'file:///welcome.html' }, setWindowOpenHandler() {}, reload() {}, isDestroyed: () => this.destroyed,
        getURL: () => this.webContents.mainFrame.url });
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isMinimized() { return false; }
    show() { this.shown++; this.visible = true; }
    focus() { this.focused++; }
    hide() { this.hidden++; this.visible = false; }
    setTitle() {}
    async loadFile() { this.emit('ready-to-show'); }
    async loadURL(url) { this.url = url; this.webContents.mainFrame.url = url; }
    close() {
      const event = { prevented: false, preventDefault() { this.prevented = true; } };
      this.emit('close', event);
      if (event.prevented) return;
      if (this.webContents.preventUnload) { this.webContents.emit('will-prevent-unload', { preventDefault() { throw new Error('Unsaved work must not be discarded.'); } }); return; }
      this.destroyed = true; this.webContents.emit('destroyed'); this.emit('closed');
    }
  }
  class FakeTray extends EventEmitter {
    constructor() { super(); if (options.trayThrows) throw new Error('fixture tray failure'); trays.push(this); }
    setToolTip() {}
    setContextMenu(menu) { this.menu = menu; }
    destroy() { this.destroyed = true; }
  }
  const persistentSession = new EventEmitter();
  Object.assign(persistentSession, { setPermissionRequestHandler(handler) { this.permissionRequest = handler; }, setPermissionCheckHandler(handler) { this.permissionCheck = handler; }, setDisplayMediaRequestHandler(handler) { this.displayRequest = handler; }, webRequest: {
    onBeforeSendHeaders: (filter, callback) => { persistentSession.headerFilter = filter; persistentSession.headerHook = callback; },
  }, cookies: { remove: async (url, name) => { persistentSession.removedCookie = { url, name }; } } });
  const electron = { nativeTheme: { themeSource: 'system' }, app, BrowserWindow: FakeWindow, Tray: FakeTray,
    Menu: { buildFromTemplate: value => value, setApplicationMenu: value => { applicationMenu = value; } },
    dialog: {
      showMessageBox: async (_window, value) => {
        dialogs.push(value);
        return { response: options.chooseWorkspace && dialogs.length === 1 ? 1 : value.cancelId ?? 0 };
      },
      showOpenDialog: async () => options.cancelPicker ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [directory] },
    },
    session: { fromPartition: name => { assert.equal(name, 'persist:ash-desktop'); return persistentSession; } },
    shell: {}, nativeImage: { createFromPath: () => ({ isEmpty: () => !!options.emptyTrayImage }) },
  };
  const syncFs = { mkdirSync() {}, existsSync: () => false, appendFileSync: (_file, value) => events.push(JSON.parse(value)) };
  const asyncFs = {
    stat: async () => {
      return { size: 300, isFile: () => true, isDirectory: () => true };
    },
    readFile: async () => JSON.stringify({ version: 1, environmentModule, workingDirectory: directory }),
  };
  const forkBackend = (_file, _args, settings) => {
    const child = new EventEmitter();
    Object.assign(child, { stdout: new EventEmitter(), stderr: new EventEmitter(), connected: true, exitCode: null, signalCode: null,
      send: () => queueMicrotask(() => { child.exitCode = 0; child.emit('exit', 0, null); }),
      kill: () => { child.exitCode = 0; child.emit('exit', 0, null); } });
    child.environment = settings.env;
    child.workingDirectory = settings.cwd;
    children.push(child); return child;
  };
  const actualPolicy = require('./policy.cjs');
  let beforeBackendReadyCalled = false;
  const readyProbe = async () => {
    if (!beforeBackendReadyCalled && options.beforeBackendReady) {
      beforeBackendReadyCalled = true;
      await options.beforeBackendReady({ get menu() { return applicationMenu; }, trays, registrations });
    }
    return true;
  };
  const fakeRequire = id => id === 'electron' ? electron : id === 'node:fs' ? syncFs : id === 'node:fs/promises' ? asyncFs
    : id === 'node:child_process' ? { fork: forkBackend, execFileSync: () => {
        if (options.knownFolderQueryFails) throw new Error('private Windows query failure');
        return directory;
      },
        execFile: (executable, args, settings, callback) => {
          databaseProbes.push({ executable, args, settings });
          callback(options.databaseProbeFails ? new Error('fixture database identity rejected') : null);
        } }
      : id === './profile.cjs' ? {
        selectProfileRoot: settings => {
          settings.report(settings.knownLocalAppData ? 'profile_root_known_folder' : 'profile_root_home_fallback');
          settings.report(options.missingProfile ? 'profile_pointers_missing' : 'profile_pointers_both');
          return path.join(directory, 'ASH');
        },
        resolveOwnerProfile: options.resolveOwnerProfile ?? (async (_root, settings) => {
          if (options.missingProfile && !reconnected) throw new Error('profile_missing');
          await settings.validateDatabase(path.join(directory, 'personal.db'));
          settings.report(options.recoveredProfile ? 'profile_recovered' : 'profile_primary');
          return { profile: { version: 1, environmentModule, workingDirectory: directory }, personalEnv: options.personalEnv || {}, recovered: !!options.recoveredProfile };
        }),
        rememberProfile: async (root, profile) => {
          if (options.backupFails) throw new Error('fixture backup failure');
          savedProfiles.push({ root, profile });
        },
        reconnectProfile: async (root, selected, settings) => {
          reconnects.push({ root, selected });
          if (options.invalidSelection) throw new Error('database_missing');
          await settings.validateDatabase(path.join(directory, 'personal.db'));
          reconnected = true;
        },
      }
      : id === './remote-backend.cjs' ? {
        readRemoteConfiguration: () => options.remoteClient ? { version: 1, enabled: true, workingDirectory: directory } : null,
        remoteClientProfile: config => require('./remote-backend.cjs').remoteClientProfile(config, fakeProcess.env),
      }
      : id === './policy.cjs' ? { ...actualPolicy, portAvailable: async () => true, probeReadiness: readyProbe }
        : require(id);
  const source = await fs.readFile(path.join(__dirname, 'main.cjs'), 'utf8');
  const fakeProcess = { argv: [executable, ...(options.args || [])], execPath: executable,
    platform: options.platform || 'win32', resourcesPath: path.join(directory, 'resources'), env: { LOCALAPPDATA: directory } };
  new Function('require', 'process', '__dirname', source)(fakeRequire, fakeProcess, __dirname);
  if (options.earlySecondLaunch) app.emit('second-instance', {}, [executable], directory, { background: false, enableAutostart: false });
  const settle = async () => { for (let index = 0; index < 8; index++) await new Promise(resolve => setImmediate(resolve)); };
  const deadline = Date.now() + 5000;
  while (!events.some(event => ['ready', 'failed'].includes(event.event)) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  await settle();
  assert.ok(events.some(event => ['ready', 'failed'].includes(event.event)), 'entry point must finish startup');
  return { app, events, registrations, queries, windows, trays, dialogs, children, executable, settle, savedProfiles, reconnects, selectedPaths, databaseProbes, directory, persistentSession,
    get menu() { return applicationMenu; },
    async cleanup() { app.quit(); await settle(); await removeFixture(directory); } };
}

test('startup records sanitized root selection and Windows query outcome before backend startup', async () => {
  for (const knownFolderQueryFails of [false, true]) {
    const harness = await desktopHarness({ knownFolderQueryFails });
    try {
      assert.deepEqual(harness.events.slice(0, 3).map(event => [event.event, event.code]), [
        ['profile', knownFolderQueryFails ? 'profile_os_query_failed' : 'profile_os_query_succeeded'],
        ['profile', knownFolderQueryFails ? 'profile_root_home_fallback' : 'profile_root_known_folder'],
        ['profile', 'profile_pointers_both'],
      ]);
      assert.ok(harness.events.findIndex(event => event.event === 'starting') >= 3);
      assert.ok(!JSON.stringify(harness.events).includes(harness.directory));
      assert.equal(harness.children.length, 1);
    } finally { await harness.cleanup(); }
  }
});

test('remote shell startup opens the workspace without consulting the retired owner profile', async t => {
  const retiredProfile = t.mock.fn(() => { throw new Error('The retired profile was accessed'); });
  const harness = await desktopHarness({ remoteClient: true, resolveOwnerProfile: retiredProfile });
  try {
    assert.equal(retiredProfile.mock.callCount(), 0);
    assert.equal(harness.databaseProbes.length, 0);
    assert.equal(harness.savedProfiles.length, 0);
    assert.equal(harness.children.length, 1);
    assert.equal(harness.children[0].workingDirectory, harness.directory);
    assert.equal(harness.children[0].environment.DATABASE_URL, undefined);
    assert.equal(harness.windows[0].url, 'http://127.0.0.1:3048/daybook');
  } finally { await harness.cleanup(); }
});

test('startup pins the validated workspace even after standalone backend changes its cwd', async () => {
  const harness = await desktopHarness({ personalEnv: { ASH_WORKSPACE_ROOT: 'Q:\\stale-workspace' } });
  try {
    assert.equal(harness.children.length, 1);
    const child = harness.children[0];
    assert.equal(child.workingDirectory, harness.directory);
    assert.equal(child.environment.ASH_WORKSPACE_ROOT, harness.directory);
    const installedBackend = path.join(harness.directory, 'resources', 'backend');
    await fs.mkdir(installedBackend, { recursive: true });
    const observed = JSON.parse(execFileSync(process.execPath, ['-e',
      'process.chdir(process.argv[1]);process.stdout.write(JSON.stringify({cwd:process.cwd(),workspace:process.env.ASH_WORKSPACE_ROOT}));', installedBackend],
    { cwd: child.workingDirectory, env: { ...process.env, ...child.environment }, windowsHide: true, timeout: 5000, encoding: 'utf8' }));
    assert.equal(observed.cwd, installedBackend);
    assert.equal(observed.workspace, harness.directory, 'Model work must stay rooted in the owner workspace, not the installed backend.');
  } finally { await harness.cleanup(); }
});

test('a quiet login starts the backend and tray without displaying or focusing a window', async () => {
  const harness = await desktopHarness({ args: ['--background'] });
  try {
    assert.equal(harness.children.length, 1);
    assert.equal(harness.windows[0].url, 'http://127.0.0.1:3048/daybook');
    assert.equal(harness.windows[0].shown, 0); assert.equal(harness.windows[0].focused, 0);
    assert.equal(harness.trays.length, 1);
    assert.ok(harness.events.some(event => event.event === 'background_ready'));
    assert.equal(harness.registrations.length, 0, 'ordinary launches never change Windows startup preferences');
    harness.app.emit('second-instance', {}, [harness.executable, '--background'], '', harness.app.lockData);
    assert.equal(harness.windows[0].shown, 0, 'an automatic second launch must stay quiet');
    harness.app.emit('second-instance', {}, [harness.executable], '', { background: false, enableAutostart: false });
    assert.equal(harness.windows[0].shown, 1); assert.equal(harness.children.length, 1);
    harness.windows[0].close();
    assert.equal(harness.windows[0].visible, false); assert.equal(harness.children[0].exitCode, null);
  } finally { await harness.cleanup(); }
});

test('manual launch displays Ash, including a manual second launch during quiet initialization', async () => {
  for (const options of [{}, { args: ['--background'], earlySecondLaunch: true }]) {
    const harness = await desktopHarness(options);
    try { assert.ok(harness.windows[0].shown > 0); assert.equal(harness.registrations.length, 0); }
    finally { await harness.cleanup(); }
  }
});

test('native launch supplies private access without a cookie, retains it while hidden and revokes it on backend exit', async () => {
  const harness = await desktopHarness();
  try {
    const native = harness.windows[0], child = harness.children[0];
    assert.deepEqual(harness.persistentSession.removedCookie, { url: 'http://127.0.0.1:3048', name: 'organizer_session' });
    const read = (patch = {}) => {
      let result;
      harness.persistentSession.headerHook({ url: 'http://127.0.0.1:3048/api/auth/status', resourceType: 'xhr',
        initiatorOrigin: 'http://127.0.0.1:3048', webContentsId: native.webContents.id, frame: native.webContents.mainFrame,
        requestHeaders: {}, ...patch }, value => { result = value.requestHeaders; });
      return result;
    };
    assert.match(child.environment.ASH_DESKTOP_ACCESS_TOKEN, /^[a-f\d]{64}$/);
    assert.notEqual(child.environment.ASH_DESKTOP_ACCESS_TOKEN, child.environment.ASH_DESKTOP_LAUNCH_TOKEN);
    assert.equal(read()['x-ash-desktop-access'], child.environment.ASH_DESKTOP_ACCESS_TOKEN);
    native.close();
    assert.equal(read()['x-ash-desktop-access'], child.environment.ASH_DESKTOP_ACCESS_TOKEN);
    // Chromium re-runs this hook on a redirect. An access header must not follow it.
    assert.equal(read({ url: 'https://outside.example/', requestHeaders: read() })['x-ash-desktop-access'], undefined);
    child.exitCode = 1; child.emit('exit', 1, null);
    assert.equal(read()['x-ash-desktop-access'], undefined);
  } finally { await harness.cleanup(); }
});

test('unsaved recording guard can cancel quit before backend shutdown, then quit after saving', async () => {
  const harness = await desktopHarness();
  try {
    const native = harness.windows[0], child = harness.children[0];
    assert.equal(typeof harness.persistentSession.displayRequest, 'function');
    native.webContents.preventUnload = true;
    harness.app.quit(); await harness.settle();
    assert.equal(native.destroyed, false); assert.equal(child.exitCode, null);
    assert.equal(harness.trays[0].destroyed, undefined);
    assert.equal(harness.events.some(event => event.event === 'stopped'), false);
    native.webContents.preventUnload = false;
    harness.app.quit(); await harness.settle();
    assert.equal(native.destroyed, true); assert.equal(child.exitCode, 0);
    assert.equal(harness.events.some(event => event.event === 'stopped'), true);
  } finally { await harness.cleanup(); }
});

test('meeting recovery download opens Save only for the owned main frame, while JSON export still works', async () => {
  const harness = await desktopHarness();
  try {
    const contents = harness.windows[0].webContents, origin = 'http://127.0.0.1:3048';
    const url = `blob:${origin}/12345678-1234-1234-1234-123456789abc`;
    function download(patch = {}, sender = contents, frame = contents.mainFrame) {
      let options = null, prevented = false;
      const item = { getInitiatorOrigin: () => origin, getURL: () => url, getURLChain: () => [url],
        getMimeType: () => 'audio/webm', getFilename: () => 'Meeting.webm', hasUserGesture: () => true,
        setSaveDialogOptions: value => { options = value; }, setSavePath: () => { throw new Error('A Save dialog is required.'); }, ...patch };
      harness.persistentSession.emit('will-download', { preventDefault: () => { prevented = true; } }, item, sender, frame);
      return { options, prevented };
    }
    const audio = download();
    assert.equal(audio.prevented, false); assert.equal(audio.options.title, 'Save your meeting audio recovery');
    assert.deepEqual(audio.options.filters, [{ name: 'WebM audio', extensions: ['webm'] }]);
    for (const result of [download({}, { ...contents }), download({}, contents, null), download({}, contents, { url: contents.mainFrame.url }),
      download({ hasUserGesture: () => false }), download({ getMimeType: () => 'video/webm' }), download({ getInitiatorOrigin: () => 'https://chatgpt.com' })]) {
      assert.equal(result.prevented, true); assert.equal(result.options, null);
    }
    const json = download({ getMimeType: () => 'application/json', getFilename: () => 'daybook-2026-11-04.json' });
    assert.equal(json.prevented, false); assert.equal(json.options.title, 'Save your organizer export');
  } finally { await harness.cleanup(); }
});

test('explicit activation registers only the exact executable and background flag, with matching get options', async () => {
  const harness = await desktopHarness({ args: ['--background', '--enable-autostart'] });
  try {
    assert.deepEqual(harness.registrations, [{ path: harness.executable, args: ['--background'], name: 'com.phoenixfeather.ash', openAtLogin: true, enabled: true }]);
    assert.ok(harness.queries.every(query => query.path === harness.executable && query.args.join('|') === '--background'));
    assert.equal(harness.menu[0].submenu.find(item => item.type === 'checkbox').checked, true);
    assert.equal(harness.trays[0].menu.find(item => item.type === 'checkbox').checked, true);
    assert.equal(harness.windows[0].shown, 0);
    assert.ok(harness.events.some(event => event.event === 'autostart_enabled'));
    const checkbox = harness.trays[0].menu.find(item => item.type === 'checkbox');
    checkbox.click({ checked: false }); await harness.settle();
    assert.equal(harness.registrations[1].openAtLogin, false);
    assert.equal(harness.menu[0].submenu.find(item => item.type === 'checkbox').checked, false);
  } finally { await harness.cleanup(); }
});

test('Windows-disabled or mismatched login entries remain unchecked and are never silently re-enabled', async () => {
  const executable = 'C:\\Users\\owner\\AppData\\Local\\Programs\\ash-desktop\\ASH.exe';
  const entry = { name: 'com.phoenixfeather.ash', path: executable, args: [], scope: 'user', enabled: true };
  for (const patch of [{ enabled: false }, { scope: 'machine' }, { args: ['unexpected'] }, { path: 'C:\\Other\\ASH.exe' }, { name: 'Different app' }]) {
    const harness = await desktopHarness({ args: ['--background'], loginSettings: { openAtLogin: true, executableWillLaunchAtLogin: true, launchItems: [{ ...entry, ...patch }] } });
    try { assert.equal(harness.menu[0].submenu.find(item => item.type === 'checkbox').checked, false); assert.equal(harness.registrations.length, 0); }
    finally { await harness.cleanup(); }
  }
});

test('quiet startup remains accessible if the tray cannot be created', async () => {
  for (const failure of [{ trayThrows: true }, { emptyTrayImage: true }]) {
    const harness = await desktopHarness({ args: ['--background'], ...failure });
    try { assert.ok(harness.windows[0].shown > 0); assert.ok(!harness.events.some(event => event.event === 'background_ready')); }
    finally { await harness.cleanup(); }
  }
});

test('quiet startup failures show an error, and failed startup never enables a login item', async () => {
  const harness = await desktopHarness({ args: ['--background', '--enable-autostart'], missingProfile: true });
  try {
    assert.ok(harness.windows[0].shown > 0);
    assert.equal(harness.dialogs[0].title, 'Ash could not open');
    assert.equal(harness.children.length, 0); assert.equal(harness.registrations.length, 0);
  } finally { await harness.cleanup(); }
});

test('a rejected startup setting reports an error without stopping the healthy backend', async () => {
  const harness = await desktopHarness({ args: ['--background', '--enable-autostart'], rejectRegistration: true });
  try {
    assert.equal(harness.dialogs[0].title, 'Ash startup setting'); assert.ok(harness.windows[0].shown > 0);
    assert.equal(harness.children[0].exitCode, null);
    assert.equal(harness.menu[0].submenu.find(item => item.type === 'checkbox').checked, false);
  } finally { await harness.cleanup(); }
});

test('development execution cannot register itself as the installed login item', async () => {
  const harness = await desktopHarness({ args: ['--enable-autostart'], packaged: false });
  try {
    assert.equal(harness.registrations.length, 0);
    assert.equal(harness.menu[0].submenu.find(item => item.type === 'checkbox').enabled, false);
  } finally { await harness.cleanup(); }
});

test('a failed read-back cannot masquerade as successful startup disablement', async () => {
  const harness = await desktopHarness({ readBackThrows: true });
  try {
    harness.menu[0].submenu.find(item => item.type === 'checkbox').click({ checked: false });
    await harness.settle();
    assert.equal(harness.dialogs[0].title, 'Ash startup setting');
    assert.ok(!harness.events.some(event => event.event === 'autostart_disabled'));
  } finally { await harness.cleanup(); }
});

test('owner menu choices during startup cancel a pending command-line enable request', async () => {
  const harness = await desktopHarness({ args: ['--background', '--enable-autostart'],
    beforeBackendReady: async pending => {
      pending.menu[0].submenu.find(item => item.type === 'checkbox').click({ checked: true });
      pending.trays[0].menu.find(item => item.type === 'checkbox').click({ checked: false });
      await new Promise(resolve => setImmediate(resolve));
    } });
  try {
    assert.deepEqual(harness.registrations.map(setting => setting.openAtLogin), [true, false]);
    assert.equal(harness.menu[0].submenu.find(item => item.type === 'checkbox').checked, false);
    assert.ok(harness.events.some(event => event.event === 'ready'));
  } finally { await harness.cleanup(); }
});

test('an owner disable choice cancels pending enablement even when Windows read-back fails', async () => {
  const harness = await desktopHarness({ args: ['--background', '--enable-autostart'], readBackThrows: true,
    beforeBackendReady: async pending => {
      pending.trays[0].menu.find(item => item.type === 'checkbox').click({ checked: false });
      await new Promise(resolve => setImmediate(resolve));
    } });
  try {
    assert.deepEqual(harness.registrations.map(setting => setting.openAtLogin), [false]);
    assert.ok(harness.events.some(event => event.event === 'ready'));
    assert.ok(!harness.events.some(event => event.event === 'autostart_enabled'));
  } finally { await harness.cleanup(); }
});

test('a recovered connection uses the same browser session and saves a recovery pointer after readiness', async () => {
  const harness = await desktopHarness({ recoveredProfile: true });
  try {
    assert.equal(harness.selectedPaths.userData, path.join(harness.directory, 'ASH', 'User Data'));
    assert.equal(harness.savedProfiles.length, 1);
    assert.equal(harness.savedProfiles[0].root, path.join(harness.directory, 'ASH'));
    assert.equal(harness.children.length, 1);
    assert.ok(harness.events.some(event => event.code === 'profile_recovered'));
    assert.ok(harness.events.some(event => event.code === 'profile_backup_saved'));
    assert.equal(harness.dialogs.length, 0);
  } finally { await harness.cleanup(); }
});

test('failure to update a recovery copy does not prevent a valid workspace opening', async () => {
  const harness = await desktopHarness({ backupFails: true });
  try {
    assert.ok(harness.events.some(event => event.event === 'ready'));
    assert.ok(harness.events.some(event => event.code === 'profile_backup_failed'));
    assert.equal(harness.dialogs.length, 0);
  } finally { await harness.cleanup(); }
});

test('the bundled read-only database identity probe must pass before a backend or backup is created', async () => {
  const harness = await desktopHarness({ databaseProbeFails: true });
  try {
    assert.equal(harness.databaseProbes.length, 1);
    assert.equal(harness.databaseProbes[0].executable, path.join(harness.directory, 'resources', 'runtime', 'node.exe'));
    assert.ok(harness.databaseProbes[0].args[2].includes('readOnly:true'));
    assert.equal(harness.children.length, 0);
    assert.equal(harness.savedProfiles.length, 0);
    assert.ok(harness.events.some(event => event.code === 'database_invalid'));
  } finally { await harness.cleanup(); }
});

test('the workspace chooser reconnects and starts exactly one owned backend', async () => {
  const harness = await desktopHarness({ missingProfile: true, chooseWorkspace: true });
  try {
    const deadline = Date.now() + 1000;
    while (!harness.events.some(event => event.event === 'ready') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(harness.events.some(event => event.event === 'ready'));
    assert.deepEqual(harness.dialogs[0].buttons, ['Try again', 'Choose existing workspace', 'Quit Ash']);
    assert.equal(harness.reconnects.length, 1);
    assert.equal(harness.children.length, 1);
    assert.equal(harness.savedProfiles.length, 1);
  } finally { await harness.cleanup(); }
});

test('canceling the chooser never changes the connection or creates a backend', async () => {
  const harness = await desktopHarness({ missingProfile: true, chooseWorkspace: true, cancelPicker: true });
  try {
    assert.equal(harness.reconnects.length, 0);
    assert.equal(harness.savedProfiles.length, 0);
    assert.equal(harness.children.length, 0);
  } finally { await harness.cleanup(); }
});

test('an invalid chosen folder reports the specific problem without launching an empty workspace', async () => {
  const harness = await desktopHarness({ missingProfile: true, chooseWorkspace: true, invalidSelection: true });
  try {
    assert.equal(harness.reconnects.length, 1);
    assert.equal(harness.children.length, 0);
    assert.equal(harness.savedProfiles.length, 0);
    assert.ok(harness.dialogs.some(value => value.message === errorMessage('database_missing')));
  } finally { await harness.cleanup(); }
});

