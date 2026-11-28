'use strict';

const { app, BrowserWindow, WebContentsView, Menu, Tray, dialog, session, shell, nativeImage, desktopCapturer, screen, nativeTheme } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { fork, execFileSync, execFile } = require('node:child_process');
const { ORIGIN, APP_ID, navigationKind, organizerExportAllowed, exportDialogOptions, desktopRequestHeaders, backendEnvironment, portAvailable, probeReadiness, errorMessage, safeLogEvent, launchOptions, loginItemEnabled } = require('./policy.cjs');
const { selectProfileRoot, resolveOwnerProfile, rememberProfile, reconnectProfile } = require('./profile.cjs');
const { createOriginalAshController } = require('./original-ash.cjs');
const { originalAshLaunchAllowed } = require('./original-ash-launch.cjs');
const { DOT_URL, signInNotice } = require('./original-ash-policy.cjs');
const { createMeetingCapture, meetingAudioDownloadAllowed, meetingAudioDialogOptions } = require('./meeting-capture.cjs');

// Ask Windows for its known folder; inherited environment variables can be absent
// or stale when the executable is launched by a different shell or at sign-in.
let knownLocalAppData, knownFolderQueryCode = 'profile_os_query_unavailable';
if (process.platform === 'win32') {
  try {
    knownLocalAppData = execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)'],
      { encoding: 'utf8', windowsHide: true, timeout: 4000, maxBuffer: 8192 }).trim();
    knownFolderQueryCode = 'profile_os_query_succeeded';
  } catch { knownFolderQueryCode = 'profile_os_query_failed'; /* Established profile roots remain available if the OS query fails. */ }
}
let profileRootError = null, localRoot;
const profileRootDiagnostics = [];
try {
  localRoot = selectProfileRoot({ knownLocalAppData, environmentLocalAppData: process.env.LOCALAPPDATA,
    home: app.getPath('home'), roamingAppData: app.getPath('appData'), report: code => profileRootDiagnostics.push(code) });
} catch (error) {
  profileRootError = error.message;
  localRoot = error.root;
  // No writes to an unverified fallback location, including redirected OneDrive.
  if (!localRoot) { dialog.showErrorBox('Ash could not open', errorMessage(profileRootError)); app.exit(1); throw new Error('profile_root_unavailable'); }
}
app.setName('ASH');
// Match native controls to the owner dark Activity palette.
nativeTheme.themeSource = 'dark';
app.setAppUserModelId(APP_ID);
app.setPath('userData', path.join(localRoot, 'User Data'));
app.enableSandbox();
let window = null, tray = null, backend = null, quitting = false, quittingComplete = false, startup = null, failureShown = false, ready = false;
let accessToken = null;
let originalAsh = null;
let meetingCapture = null, shutdownStarted = false;
let signInNoticeOpen = false;
const initialLaunch = launchOptions(process.argv);
let windowRequested = !initialLaunch.background, enableAutostartPending = initialLaunch.enableAutostart, menusConfigured = false;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function log(event, code) {
  try {
    fs.mkdirSync(localRoot, { recursive: true });
    const destination = path.join(localRoot, 'desktop-status.log');
    if (fs.existsSync(destination) && fs.statSync(destination).size > 100_000) fs.writeFileSync(destination, '', 'utf8');
    fs.appendFileSync(destination, safeLogEvent(event, code), 'utf8');
  } catch { /* Logging must never prevent an owner from opening or closing Ash. */ }
}

// Emit only after the selected write root passed the safety checks.
log('profile', knownFolderQueryCode);
for (const code of profileRootDiagnostics) log('profile', code);

function resources() {
  if (app.isPackaged) return process.resourcesPath;
  if (process.env.ASH_DESKTOP_RESOURCES && path.isAbsolute(process.env.ASH_DESKTOP_RESOURCES)) return process.env.ASH_DESKTOP_RESOURCES;
  return path.join(__dirname, '.stage');
}

function showWindow() {
  windowRequested = true;
  if (!window || window.isDestroyed()) return;
  if (menusConfigured) refreshMenus();
  if (window.isMinimized()) window.restore();
  window.show(); window.focus(); log('opened');
}

function loginItemOptions() { return { path: process.execPath, args: ['--background'] }; }
function canSetAutostart() { return app.isPackaged && process.platform === 'win32'; }
function autostartEnabled() {
  if (!canSetAutostart()) return false;
  try { return loginItemEnabled(app.getLoginItemSettings(loginItemOptions()), process.execPath); }
  catch { return false; }
}

async function setAutostart(enabled) {
  try {
    if (!canSetAutostart()) throw new Error('autostart_failed');
    // Electron's Windows read-back uses the AppUserModelID, even when a custom
    // name was supplied to the setter. Keep the Run value and app identity equal.
    app.setLoginItemSettings({ ...loginItemOptions(), name: APP_ID, openAtLogin: enabled, enabled });
    // Menu rendering may fall back to unchecked on a read error; writes require a
    // successful read-back so a registry failure cannot look like confirmation.
    if (loginItemEnabled(app.getLoginItemSettings(loginItemOptions()), process.execPath) !== enabled) throw new Error('autostart_failed');
    log(enabled ? 'autostart_enabled' : 'autostart_disabled');
  } catch {
    log('failed', 'autostart_failed');
    showWindow();
    await dialog.showMessageBox(window || undefined, { type: 'error', title: 'Ash startup setting',
      message: errorMessage('autostart_failed'), buttons: ['OK'] });
  } finally { if (menusConfigured) refreshMenus(); }
}

function autostartMenuItem() {
  return { label: 'Start Ash when I sign in', type: 'checkbox', checked: autostartEnabled(), enabled: canSetAutostart(),
    click: item => {
      // An explicit owner choice supersedes the initial command-line request,
      // even when Windows cannot confirm that choice immediately.
      enableAutostartPending = false;
      void setAutostart(item.checked);
    } };
}

async function openExternal(url) {
  if (navigationKind(url) !== 'external') { log('external_link_blocked'); return; }
  try { await shell.openExternal(url); } catch { /* The operating system may not have a handler. */ }
}

function showOriginalAsh() {
  if (!ready || quitting) return;
  try {
    showWindow();
    originalAsh ??= createOriginalAshController({ hostWindow: window, WebContentsView, session, shell, onDiagnostic: originalAshDiagnostic });
    if (originalAsh.show().phase === 'open_failed') throw new Error('original_ash_open_failed');
  } catch {
    originalAsh?.destroy(); originalAsh = null;
    void dialog.showMessageBox(window || undefined, { type: 'error', title: 'Original Ash',
      message: 'The ChatGPT view could not open. You can still use Open in your browser instead.', buttons: ['OK'] });
  }
}

function originalAshDiagnostic(diagnostic) {
  // The controller emits fixed categories only: never URLs, account data or credentials.
  try {
    const destination = path.join(localRoot, 'original-ash-network.log');
    if (fs.existsSync(destination) && fs.statSync(destination).size > 32_000) fs.writeFileSync(destination, '', 'utf8');
    fs.appendFileSync(destination, JSON.stringify({ at: new Date().toISOString(), ...diagnostic }) + '\n', 'utf8');
  } catch { /* Diagnostics cannot interrupt sign-in. */ }
  const notice = signInNotice(diagnostic);
  if (!notice || signInNoticeOpen || quitting) return;
  const controller = originalAsh, host = window;
  if (!controller || !host || host.isDestroyed()) return;
  signInNoticeOpen = true;
  // Let the cancelled navigation finish before presenting the recovery choice.
  setImmediate(async () => {
    try {
      if (window !== host || host.isDestroyed() || originalAsh !== controller || quitting || !controller.getStatus().visible) return;
      const { response } = await dialog.showMessageBox(host, notice);
      if (quitting || originalAsh !== controller || window !== host || host.isDestroyed() || !controller.getStatus().visible) return;
      if (response === 0) controller.home();
      else if (response === 1) await shell.openExternal(DOT_URL);
      else showWorkspace();
    } catch { /* The local toolbar retains the same recovery actions. */ }
    finally { signInNoticeOpen = false; }
  });
}

function showWorkspace() {
  originalAsh?.hide();
  showWindow();
}

function handleOriginalAshLaunch(url) {
  if (!originalAshLaunchAllowed(url, window?.webContents.mainFrame.url, ready && !quitting)) return false;
  showOriginalAsh();
  return true;
}

function configureWindow() {
  const persistentSession = session.fromPartition('persist:ash-desktop');
  meetingCapture = createMeetingCapture({ session: persistentSession, desktopCapturer, screen, dialog,
    getWindow: () => window, isReady: () => ready && !!backend && !quitting, platform: process.platform });
  persistentSession.webRequest.onBeforeSendHeaders({ urls: ['<all_urls>'] }, (details, callback) => {
    callback({ requestHeaders: desktopRequestHeaders(details, {
      token: accessToken, webContentsId: window?.webContents.id, mainFrame: window?.webContents.mainFrame,
      ready: ready && !!backend && !quitting,
    }) });
  });
  persistentSession.on('will-download', (event, item, contents, frame) => {
    try {
      if (!ready || !window || contents !== window.webContents || frame !== contents.mainFrame) { event.preventDefault(); return; }
      const download = { initiatorOrigin: item.getInitiatorOrigin(), pageUrl: contents.getURL(),
        url: item.getURL(), urlChain: item.getURLChain(), mimeType: item.getMimeType(),
        filename: item.getFilename(), hasUserGesture: item.hasUserGesture() };
      const audio = meetingAudioDownloadAllowed(download);
      if (!audio && !organizerExportAllowed(download)) { event.preventDefault(); return; }
      // Never setSavePath: Electron must ask the owner where to put this export.
      item.setSaveDialogOptions((audio ? meetingAudioDialogOptions : exportDialogOptions)(item.getFilename(), app.getPath('downloads'), localRoot));
    } catch { event.preventDefault(); }
  });
  const icon = path.join(__dirname, 'assets', 'ash.ico');
  window = new BrowserWindow({ title: 'ASH', width: 1280, height: 900, minWidth: 420, minHeight: 640, show: false,
    backgroundColor: '#171d28', ...(fs.existsSync(icon) ? { icon } : {}),
    webPreferences: { session: persistentSession, sandbox: true, contextIsolation: true, nodeIntegration: false,
      nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webSecurity: true, allowRunningInsecureContent: false,
      webviewTag: false, devTools: false, spellcheck: true } });
  window.webContents.on('page-title-updated', event => { event.preventDefault(); window?.setTitle('ASH'); });
  window.webContents.on('did-start-navigation', (_event, _url, inPlace, isMainFrame) => { if (isMainFrame && !inPlace) meetingCapture?.revoke(); });
  window.webContents.on('render-process-gone', () => meetingCapture?.revoke());
  window.webContents.on('destroyed', () => meetingCapture?.revoke());
  window.webContents.on('will-prevent-unload', () => {
    // Do not preventDefault: that would override the renderer's unsaved-work guard.
    // In particular, keep its backend running so pending audio can finish saving.
    if (quitting && !shutdownStarted) quitting = false;
    showWindow();
    void dialog.showMessageBox(window || undefined, { type: 'info', title: 'Finish saving in Ash',
      message: 'Ash still has work to finish saving.', detail: 'Stop any recording and wait for it to save before closing or reloading Ash.',
      buttons: ['Return to Ash'] }).catch(() => {});
  });
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.on('will-navigate', (event, legacyUrl) => {
    if (handleOriginalAshLaunch(event.url || legacyUrl)) { event.preventDefault(); return; }
    if (navigationKind(event.url || legacyUrl) !== 'internal') event.preventDefault();
  });
  window.webContents.on('will-redirect', (event, legacyUrl) => { if (navigationKind(event.url || legacyUrl) !== 'internal') event.preventDefault(); });
  window.webContents.on('will-frame-navigate', event => {
    if (event.isMainFrame && handleOriginalAshLaunch(event.url)) { event.preventDefault(); return; }
    const kind = navigationKind(event.url);
    if (kind === 'internal') return;
    event.preventDefault();
    if (event.isMainFrame && kind === 'external') void openExternal(event.url);
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (handleOriginalAshLaunch(url)) return { action: 'deny' };
    const kind = navigationKind(url);
    if (kind === 'internal') void window.loadURL(url).catch(() => showFailure('page_failed'));
    else if (kind === 'external') void openExternal(url);
    return { action: 'deny' };
  });
  window.on('close', event => {
    if (!quitting && tray) { event.preventDefault(); windowRequested = false; window.hide(); log('hidden'); }
  });
  window.on('closed', () => { window = null; if (quitting) finishQuit(); else app.quit(); });
  window.once('ready-to-show', () => { if (windowRequested || !tray) showWindow(); });
  // The native app no longer relies on an old browser login. Clear only that
  // legacy cookie; Google connection cookies and the rest of this profile stay.
  return persistentSession.cookies.remove(ORIGIN, 'organizer_session')
    .then(() => window.loadFile(path.join(__dirname, 'welcome.html')));
}

function refreshMenus() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Ash', submenu: [
      { label: 'Show Ash', accelerator: 'CmdOrCtrl+Shift+A', click: showWindow },
      { label: 'Open original Ash', click: showOriginalAsh },
      { label: 'Back to workspace', accelerator: 'CmdOrCtrl+Shift+H', click: showWorkspace },
      { label: 'Keep running in background', click: () => window?.close() },
      autostartMenuItem(),
      { type: 'separator' }, { label: 'Quit Ash', accelerator: 'CmdOrCtrl+Q', click: () => app.quit() },
    ] },
    { role: 'editMenu' },
    { label: 'View', submenu: [{ label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => {
      if (!ready) return;
      if (originalAsh?.getStatus().visible) originalAsh.reload(); else window?.webContents.reload();
    } },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
    { label: 'Help', submenu: [{ label: 'About Ash', click: () => dialog.showMessageBox(window, { type: 'info', title: 'ASH',
      message: 'ASH — Automated Studio Helper', detail: 'Your projects, conversations and next steps, together.\n\nClosing the window keeps Ash’s automatic updates running in the background. Choose Quit Ash to stop them. Open Ash again to resume.', buttons: ['OK'] }) }] },
  ]));
  tray?.setContextMenu(Menu.buildFromTemplate([{ label: 'Open Ash', click: showWindow }, autostartMenuItem(),
    { type: 'separator' }, { label: 'Quit Ash', click: () => app.quit() }]));
}

function configureMenus() {
  try {
    const image = nativeImage.createFromPath(path.join(__dirname, 'assets', 'ash.ico'));
    if (!image.isEmpty()) {
      tray = new Tray(image);
      tray.setToolTip('Ash — automatic updates continue in the background');
      tray.on('double-click', showWindow);
    }
  } catch { tray?.destroy(); tray = null; }
  menusConfigured = true;
  refreshMenus();
}

async function validateExistingDatabase(database) {
  const node = path.join(resources(), 'runtime', 'node.exe');
  try { if (!(await fsp.stat(node)).isFile()) throw new Error('missing'); }
  catch { throw new Error('resources_missing'); }
  // The bundled runtime opens read-only and checks organizer identity before
  // the application can run migrations or create anything. Never print rows.
  const code = `const {DatabaseSync}=require('node:sqlite');let db;
    try{db=new DatabaseSync(process.argv[1],{readOnly:true});
      const names=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name));
      if(!['owners','daybook_source_state','ash_turns'].every(name=>names.has(name)))process.exitCode=1;
      else if(!db.prepare("SELECT 1 AS present FROM owners WHERE id='owner'").get())process.exitCode=1;
    }catch{process.exitCode=1;}finally{db?.close();}`;
  const environment = { ...process.env };
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE']) delete environment[key];
  await new Promise((resolve, reject) => execFile(node, ['--no-warnings', '-e', code, database],
    { env: environment, windowsHide: true, timeout: 8000, maxBuffer: 4096 },
    error => error ? reject(new Error('database_invalid')) : resolve()));
}

async function readOwnerProfile() {
  if (profileRootError) throw new Error(profileRootError);
  return resolveOwnerProfile(localRoot, { report: code => log('profile', code), shouldStop: () => quitting,
    validateDatabase: validateExistingDatabase });
}

async function stopBackend() {
  accessToken = null;
  const child = backend;
  if (!child) return;
  backend = null; ready = false;
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise(resolve => {
    const timer = setTimeout(() => { child.kill(); resolve(); }, 15_000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    if (child.connected) {
      try { child.send({ type: 'ash-desktop-shutdown' }, () => {}); } catch { child.kill(); }
    } else child.kill();
  });
}

async function startBackend() {
  if (startup) return startup;
  startup = (async () => {
    log('starting');
    const { readRemoteConfiguration, remoteClientProfile } = require('./remote-backend.cjs');
    const remoteConfiguration = readRemoteConfiguration();
    const { profile, personalEnv } = remoteConfiguration ? remoteClientProfile(remoteConfiguration) : await readOwnerProfile();
    if (quitting) return;
    if (!await portAvailable()) throw new Error('port_in_use');
    const root = resources();
    const node = path.join(root, 'runtime', 'node.exe'), bootstrap = path.join(root, 'runtime', 'backend.cjs'), entry = path.join(root, 'backend', 'server.js');
    try {
      for (const file of [node, bootstrap, entry]) if (!(await fsp.stat(file)).isFile()) throw new Error('missing');
    } catch { throw new Error('resources_missing'); }
    if (quitting) return;
    const token = randomBytes(32).toString('hex');
    accessToken = randomBytes(32).toString('hex');
    const env = backendEnvironment(personalEnv, token, accessToken);
    // Next's standalone entry changes cwd to its installed backend. Pin the validated
    // owner workspace explicitly, overriding stale environment-module values.
    env.ASH_WORKSPACE_ROOT = profile.workingDirectory;
    const child = fork(bootstrap, [entry], { execPath: node, execArgv: [], cwd: profile.workingDirectory, env,
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    backend = child;
    // Server output can contain private data. Only controlled event codes enter the desktop log.
    child.stdout?.on('data', () => {}); child.stderr?.on('data', () => {});
    let childFailed = false;
    child.on('error', () => { childFailed = true; });
    child.on('exit', () => {
      childFailed = true;
      if (backend === child) {
        accessToken = null;
        backend = null;
        if (ready && !quitting) { ready = false; void showFailure('backend_stopped'); }
      }
    });
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && !quitting && !childFailed) {
      if (await probeReadiness(token)) {
        if (quitting || childFailed) break;
        // Save only the workspace that actually started. Failed selections must
        // never replace the last successful recovery pointer.
        try { if (!remoteConfiguration) await rememberProfile(localRoot, profile); log('profile', 'profile_backup_saved'); }
        catch { log('profile', 'profile_backup_failed'); }
        ready = true; log('ready');
        await window.loadURL(`${ORIGIN}/daybook`);
        if (!windowRequested && tray) log('background_ready');
        if (enableAutostartPending) { enableAutostartPending = false; await setAutostart(true); }
        return;
      }
      await pause(350);
    }
    if (!quitting) throw new Error('backend_start_failed');
  })();
  try { await startup; }
  catch (error) { await stopBackend(); if (!quitting) await showFailure(error?.message); }
  finally { startup = null; }
}

async function showFailure(code) {
  if (quitting || failureShown) return;
  originalAsh?.hide();
  failureShown = true; log('failed', code);
  showWindow();
  const recoverable = new Set(['profile_missing', 'profile_invalid', 'profile_root_conflict', 'profile_root_unavailable',
    'workspace_unavailable', 'environment_invalid', 'database_missing', 'database_invalid', 'profile_save_failed', 'profile_write_failed']);
  const canReconnect = recoverable.has(code);
  const result = await dialog.showMessageBox(window || undefined, { type: 'error', title: 'Ash could not open',
    message: errorMessage(code), ...(canReconnect ? { detail: 'Choose the folder containing your existing Ash workspace to reconnect it. Ash will check that your saved database is there.' } : {}),
    buttons: canReconnect ? ['Try again', 'Choose existing workspace', 'Quit Ash'] : ['Try again', 'Quit Ash'],
    defaultId: 0, cancelId: canReconnect ? 2 : 1, noLink: true });
  if (canReconnect && result.response === 1) {
    const selected = await dialog.showOpenDialog(window || undefined, { title: 'Choose your existing Ash workspace',
      buttonLabel: 'Use this workspace', properties: ['openDirectory', 'dontAddToRecent'] }).catch(() => ({ canceled: true, filePaths: [] }));
    if (!selected.canceled && selected.filePaths.length === 1) {
      try {
        await reconnectProfile(localRoot, selected.filePaths[0], { report: value => log('profile', value),
          shouldStop: () => quitting, validateDatabase: validateExistingDatabase });
        profileRootError = null;
        log('profile', 'profile_reconnected');
      } catch (error) {
        log('failed', error.message);
        await dialog.showMessageBox(window || undefined, { type: 'error', title: 'Workspace could not be connected',
          message: errorMessage(error.message), buttons: ['OK'] });
      }
    }
  }
  failureShown = false;
  if (result.response === (canReconnect ? 2 : 1)) app.quit();
  else {
    await stopBackend();
    if (startup) await pause(0);
    // Queue after the prior startup promise unwinds; retries never attach to a foreign server.
    setTimeout(() => { if (!quitting) void startBackend(); }, 50);
  }
}

function finishQuit() {
  if (shutdownStarted) return;
  shutdownStarted = true; log('quitting');
  meetingCapture?.revoke();
  originalAsh?.destroy(); originalAsh = null;
  void stopBackend().finally(() => { quittingComplete = true; tray?.destroy(); tray = null; log('stopped'); app.quit(); });
}

const single = app.requestSingleInstanceLock(initialLaunch);
if (!single) app.quit();
else {
  app.on('second-instance', (_event, argv, _directory, additionalData) => {
    const launch = additionalData && typeof additionalData.background === 'boolean' && typeof additionalData.enableAutostart === 'boolean'
      ? additionalData : launchOptions(argv);
    if (launch.enableAutostart) {
      if (ready) void setAutostart(true);
      else enableAutostartPending = true;
    }
    if (!launch.background) showWindow();
  });
  app.on('activate', showWindow);
  app.on('window-all-closed', () => { if (!tray && !quitting) app.quit(); });
  app.on('before-quit', event => {
    if (quittingComplete) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    // BrowserWindow.close asks the page's beforeunload guard before any backend
    // shutdown. A recording/upload can therefore cancel quitting without losing
    // the local service it needs to save. A completed close continues in 'closed'.
    if (window && !window.isDestroyed()) window.close();
    else finishQuit();
  });
  app.whenReady().then(async () => { configureMenus(); await configureWindow(); await startBackend(); })
    .catch(() => { void showFailure('backend_start_failed'); });
}
