'use strict';
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { isIP } = require('node:net');
const { DOT_URL, PARTITION, isPublicAddress, isOfficialNavigation, requestPolicy, stripDesktopHeaders, toolbarControl } = require('./original-ash-policy.cjs');
const TOOLBAR_FILE = path.join(__dirname, 'original-ash-toolbar.html');
const TOOLBAR_URL = pathToFileURL(TOOLBAR_FILE).href;
const SAFE_PREFERENCES = Object.freeze({ nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
  contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false, webviewTag: false,
  devTools: false, navigateOnDragDrop: false, safeDialogs: true, backgroundThrottling: true });

const DIAGNOSTIC_LIMIT = 48;
const DIAGNOSTIC_OWNERS = new WeakMap();
const RESOURCE_TYPES = new Set(['mainFrame','subFrame','stylesheet','script','image','font','object','xhr','ping','cspReport','media','webSocket','other']);
function diagnosticDestination(value) {
  try {
    const url = new URL(value);
    if (['about:','data:','blob:'].includes(url.protocol)) return 'inline';
    let host = url.hostname.toLowerCase();
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    if (host.endsWith('.')) host = host.slice(0, -1);
    if (host === 'accounts.google.com') return 'google_sign_in';
    if (host === 'appleid.apple.com') return 'apple_sign_in';
    if (['login.microsoftonline.com','login.live.com'].includes(host)) return 'microsoft_sign_in';
    if (['localhost','localhost.localdomain'].includes(host) || ['.local','.internal','.lan'].some(suffix => host.endsWith(suffix)) || (isIP(host) && !isPublicAddress(host))) return 'local_or_private';
    if (host === 'chatgpt.com' || host.endsWith('.chatgpt.com')) return 'chatgpt';
    if (['auth.openai.com','auth0.openai.com'].includes(host) || host.endsWith('.auth.openai.com')) return 'openai_auth';
    if (host === 'openai.com' || host.endsWith('.openai.com')) return 'openai_other';
    if (['oaistatic.com','oaiusercontent.com','oaistatsig.com'].some(base => host === base || host.endsWith('.' + base))) return 'openai_asset';
    if (host === 'challenges.cloudflare.com') return 'challenge';
    if (['workos.com','workoscdn.com'].some(base => host === base || host.endsWith('.' + base)) || host === 'workos.imgix.net') return 'workos';
    return 'other';
  } catch { return 'invalid'; }
}
function diagnosticNetworkError(value) {
  // Error messages may contain URLs or account details. Return only a fixed classification.
  if (value === 'net::ERR_ABORTED') return 'aborted';
  if (['net::ERR_BLOCKED_BY_CLIENT','net::ERR_BLOCKED_BY_RESPONSE','net::ERR_ACCESS_DENIED'].includes(value)) return 'blocked';
  if (['net::ERR_NAME_NOT_RESOLVED','net::ERR_NAME_RESOLUTION_FAILED'].includes(value)) return 'dns';
  if (['net::ERR_CONNECTION_TIMED_OUT','net::ERR_TIMED_OUT'].includes(value)) return 'timeout';
  if (['net::ERR_CONNECTION_CLOSED','net::ERR_CONNECTION_RESET','net::ERR_CONNECTION_REFUSED','net::ERR_CONNECTION_FAILED'].includes(value)) return 'connection';
  if (['net::ERR_CERT_AUTHORITY_INVALID','net::ERR_CERT_COMMON_NAME_INVALID','net::ERR_CERT_DATE_INVALID','net::ERR_SSL_PROTOCOL_ERROR'].includes(value)) return 'tls';
  if (['net::ERR_INTERNET_DISCONNECTED','net::ERR_NETWORK_CHANGED'].includes(value)) return 'offline';
  return 'other';
}

// The official site and local toolbar are sibling native views above the existing ASH workspace.
// Neither receives a preload/IPC bridge, the owner session, or access to the host renderer.
function createOriginalAshController({ hostWindow, WebContentsView, session, shell, onStatus, onDiagnostic } = {}) {
  let current = null;
  let remoteSession = null;
  let removeSessionListeners = null;
  const state = { phase: 'closed', open: false, visible: false, initialized: false, signInVerified: false, originalAshVerified: false,
    blockedRequests: 0, blockedNavigations: 0, blockedDownloads: 0, blockedPermissions: 0 };
  const getStatus = () => ({ ...state });
  function publish(patch = {}) {
    Object.assign(state, patch);
    try { onStatus?.(getStatus()); } catch { /* Status consumers must not affect browser isolation. */ }
  }
  function blocked(key) { publish({ [key]: state[key] + 1 }); }
  function diagnostic(entry, kind, details = {}, extra = {}) {
    if (!active(entry) || DIAGNOSTIC_OWNERS.get(remoteSession) !== entry) return;
    if (Number.isInteger(details.webContentsId) && details.webContentsId > 0 && entry.remoteContents && details.webContentsId !== entry.remoteContents.id) return;
    const item = { kind, resourceType: RESOURCE_TYPES.has(details.resourceType) ? details.resourceType : 'other', destination: diagnosticDestination(details.url) };
    if (kind === 'network_failed') item.error = diagnosticNetworkError(details.error);
    if (kind === 'http_error' && Number.isInteger(extra.status) && extra.status >= 400 && extra.status <= 599) item.status = extra.status;
    const key = JSON.stringify(item);
    const providerNotice = kind === 'policy_blocked' && item.resourceType === 'mainFrame' && ['google_sign_in','apple_sign_in','microsoft_sign_in'].includes(item.destination);
    // Reserve the final three slots for actionable sign-in notices after noisy network failures.
    const limit = providerNotice ? DIAGNOSTIC_LIMIT : DIAGNOSTIC_LIMIT - 3;
    if (entry.diagnostics.has(key) || entry.diagnostics.size >= limit) return;
    entry.diagnostics.add(key);
    try { onDiagnostic?.(Object.freeze(item)); } catch { /* Diagnostics never affect navigation. */ }
  }
  function hostAlive() { return !!hostWindow && !hostWindow.isDestroyed(); }
  function active(entry = current) { return !!entry && current === entry && !entry.disposed && hostAlive(); }
  function fail(entry, phase = 'load_failed') {
    if (!active(entry)) return;
    entry.failed = true;
    publish({ phase });
  }
  function closeContents(contents) {
    if (!contents || contents.isDestroyed()) return;
    try { contents.close({ waitForBeforeUnload: false }); } catch { /* Already closing. */ }
  }
  function detach(entry) {
    if (!entry) return;
    for (const view of [entry.toolbar, entry.view]) {
      if (!view) continue;
      try { view.setVisible(false); } catch { /* Already disposed by Electron. */ }
      if (hostAlive()) {
        try { hostWindow.contentView.removeChildView(view); } catch { /* Host is closing. */ }
      }
    }
    entry.attached = false;
  }
  function dispose(entry) {
    if (!entry || entry.disposed) return;
    entry.disposed = true;
    detach(entry);
    if (entry.layout) hostWindow.removeListener('resize', entry.layout);
    if (entry.hostClosed) hostWindow.removeListener('closed', entry.hostClosed);
    closeContents(entry.toolbarContents);
    closeContents(entry.remoteContents);
    if (current === entry) {
      current = null;
      removeSessionListeners?.();
      removeSessionListeners = null;
      // Keep fail-closed network/permission handlers installed for any surviving service workers.
      publish({ phase: 'closed', open: false, visible: false, initialized: false });
    }
  }
  function destroy() { dispose(current); return getStatus(); }
  function hide() {
    if (active()) {
      detach(current);
      publish({ open: false, visible: false });
      if (!hostWindow.webContents.isDestroyed()) hostWindow.webContents.focus();
    }
    return getStatus();
  }
  function configureRemoteSession(entry) {
    remoteSession = session.fromPartition(PARTITION);
    remoteSession.setPermissionRequestHandler((_contents, _permission, callback) => { blocked('blockedPermissions'); callback(false); });
    remoteSession.setPermissionCheckHandler(() => false);
    remoteSession.setDevicePermissionHandler(() => false);
    const download = event => { event.preventDefault(); blocked('blockedDownloads'); };
    remoteSession.on('will-download', download);
    DIAGNOSTIC_OWNERS.set(remoteSession, entry);
    remoteSession.webRequest.onErrorOccurred({ urls: ['<all_urls>'] }, details => diagnostic(entry, 'network_failed', details));
    remoteSession.webRequest.onResponseStarted({ urls: ['<all_urls>'] }, details => {
      if (Number.isInteger(details.statusCode) && details.statusCode >= 400 && details.statusCode <= 599) diagnostic(entry, 'http_error', details, { status: details.statusCode });
    });
    removeSessionListeners = () => {
      remoteSession.removeListener('will-download', download);
      if (DIAGNOSTIC_OWNERS.get(remoteSession) === entry) {
        DIAGNOSTIC_OWNERS.delete(remoteSession);
        remoteSession.webRequest.onErrorOccurred(null);
        remoteSession.webRequest.onResponseStarted(null);
      }
    };
    remoteSession.webRequest.onBeforeSendHeaders({ urls: ['<all_urls>'] }, (details, callback) => {
      callback({ requestHeaders: stripDesktopHeaders(details.requestHeaders) });
    });
    remoteSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
      const entry = current;
      const policy = requestPolicy(details.url);
      const isTop = details.resourceType === 'mainFrame';
      const reject = kind => {
        if (active(entry)) { blocked('blockedRequests'); diagnostic(entry, kind, details); if (isTop) fail(entry, 'navigation_blocked'); }
        callback({ cancel: true });
      };
      if (!active(entry)) return reject('inactive_request');
      if (!policy.allowed || (isTop && !isOfficialNavigation(details.url))) return reject('policy_blocked');
      if (!policy.hostname) return callback({ cancel: false });
      let completed = false;
      const finish = (allowed, reason) => {
        if (completed) return;
        completed = true;
        clearTimeout(timeout);
        if (!active(entry)) reject('inactive_request'); else if (!allowed) reject(reason); else callback({ cancel: false });
      };
      const timeout = setTimeout(() => finish(false, 'dns_timeout'), 6000);
      // Same-session Chromium resolution is defense in depth with the domain list and local-network
      // permission denial. It is not an OS-level firewall or a guarantee against DNS rebinding.
      Promise.resolve().then(() => remoteSession.resolveHost(policy.hostname, { cacheUsage: 'allowed' }))
        .then(result => {
          if (!Array.isArray(result?.endpoints) || result.endpoints.length === 0) return finish(false, 'dns_empty');
          const publicOnly = result.endpoints.every(endpoint => isPublicAddress(endpoint.address));
          finish(publicOnly, 'dns_nonpublic');
        })
        .catch(() => finish(false, 'dns_failed'));
    });
    return remoteSession;
  }
  function loadRemote(entry, url) {
    if (!active(entry) || !isOfficialNavigation(url)) return;
    entry.failed = false;
    publish({ phase: 'loading' });
    const sequence = entry.loadSequence = (entry.loadSequence || 0) + 1;
    try { Promise.resolve(entry.remoteContents.loadURL(url)).catch(error => {
      if (entry.loadSequence === sequence && error?.code !== 'ERR_ABORTED' && error?.errno !== -3) fail(entry);
    }); } catch { fail(entry); }
  }
  function runControl(entry, control) {
    if (!active(entry)) return;
    const contents = entry.remoteContents;
    try {
      if (control === 'close') return hide();
      if (control === 'browser') {
        Promise.resolve(shell.openExternal(DOT_URL)).catch(() => { if (active(entry)) publish({ phase: 'browser_open_failed' }); });
      } else if (control === 'home') home();
      else if (control === 'back' && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
      else if (control === 'forward' && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
      else if (control === 'reload') { entry.diagnostics.clear(); contents.reloadIgnoringCache(); }
    } catch { fail(entry); }
  }
  function create() {
    if (!hostAlive()) throw new Error('ASH host window is unavailable');
    const entry = { toolbar: null, view: null, toolbarContents: null, remoteContents: null, disposed: false, failed: false, attached: false, diagnostics: new Set() };
    current = entry;
    try {
      const isolatedSession = configureRemoteSession(entry);
      const toolbarSession = session.fromPartition('ash-original-toolbar');
      toolbarSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      toolbarSession.setPermissionCheckHandler(() => false);
      toolbarSession.setDevicePermissionHandler(() => false);
      toolbarSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
        callback({ cancel: details.url !== TOOLBAR_URL });
      });
      entry.toolbar = new WebContentsView({ webPreferences: { ...SAFE_PREFERENCES, session: toolbarSession } });
      entry.toolbarContents = entry.toolbar.webContents;
      entry.view = new WebContentsView({ webPreferences: { ...SAFE_PREFERENCES, session: isolatedSession } });
      entry.remoteContents = entry.view.webContents;
      entry.toolbar.setBackgroundColor('#171d28');
      entry.view.setBackgroundColor('#171d28');
      entry.toolbar.setVisible(false);
      entry.view.setVisible(false);
      // Cache WebContents before the native view wrappers can be destroyed by host shutdown.
      const toolbar = entry.toolbarContents;
      const remote = entry.remoteContents;
      entry.layout = () => {
        if (!active(entry)) return;
        const [rawWidth, rawHeight] = hostWindow.getContentSize();
        const width = Math.max(0, rawWidth), height = Math.max(0, rawHeight);
        const toolbarHeight = Math.min(height, width < 700 ? 228 : 142);
        entry.toolbar.setBounds({ x: 0, y: 0, width, height: toolbarHeight });
        entry.view.setBounds({ x: 0, y: toolbarHeight, width, height: Math.max(0, height - toolbarHeight) });
      };
      entry.hostClosed = () => dispose(entry);
      hostWindow.on('resize', entry.layout);
      hostWindow.on('closed', entry.hostClosed);
      const toolbarNavigation = (event, legacyUrl) => {
        const url = typeof legacyUrl === 'string' ? legacyUrl : event.url;
        event.preventDefault();
        if (!active(entry) || !entry.attached || toolbar.getURL() !== TOOLBAR_URL) return;
        const control = toolbarControl(url);
        if (control) runControl(entry, control);
      };
      // Only the first navigation event dispatches controls; no IPC or remote-to-native bridge.
      toolbar.on('will-navigate', event => event.preventDefault());
      toolbar.on('will-frame-navigate', toolbarNavigation);
      toolbar.on('will-redirect', event => event.preventDefault());
      toolbar.on('will-attach-webview', event => event.preventDefault());
      toolbar.setWindowOpenHandler(() => ({ action: 'deny' }));
      toolbar.on('page-title-updated', event => event.preventDefault());
      const remoteNavigation = (event, legacyUrl, _inPlace, legacyIsMainFrame) => {
        const url = typeof legacyUrl === 'string' ? legacyUrl : event.url;
        const isMainFrame = typeof event.isMainFrame === 'boolean' ? event.isMainFrame : legacyIsMainFrame !== false;
        if (!requestPolicy(url).allowed || (isMainFrame && !isOfficialNavigation(url))) {
          event.preventDefault(); blocked('blockedNavigations');
          diagnostic(entry, 'policy_blocked', { url, resourceType: isMainFrame ? 'mainFrame' : 'subFrame' });
          if (isMainFrame) fail(entry, 'navigation_blocked');
        }
      };
      remote.on('will-navigate', remoteNavigation);
      remote.on('will-frame-navigate', remoteNavigation);
      remote.on('will-redirect', remoteNavigation);
      remote.on('will-attach-webview', event => event.preventDefault());
      remote.setWindowOpenHandler(details => {
        if (!details.postBody && isOfficialNavigation(details.url)) loadRemote(entry, details.url);
        else { blocked('blockedNavigations'); diagnostic(entry, 'policy_blocked', { url: details.url, resourceType: 'mainFrame' }); fail(entry, 'navigation_blocked'); }
        return { action: 'deny' };
      });
      remote.on('page-title-updated', event => event.preventDefault());
      remote.on('did-start-navigation', (event, _url, legacyIsInPlace, legacyIsMainFrame) => {
        const isMainFrame = typeof event.isMainFrame === 'boolean' ? event.isMainFrame : legacyIsMainFrame;
        const isSameDocument = typeof event.isSameDocument === 'boolean' ? event.isSameDocument : legacyIsInPlace === true;
        if (isMainFrame && !isSameDocument && active(entry)) { entry.failed = false; publish({ phase: 'loading' }); }
      });
      remote.on('did-navigate', (_event, _url, httpResponseCode) => { if (httpResponseCode >= 400) fail(entry, 'http_error'); });
      remote.on('did-finish-load', () => { if (active(entry) && !entry.failed) publish({ phase: 'ready_unverified' }); });
      remote.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
        if (isMainFrame !== false && code !== -3) fail(entry);
      });
      remote.on('render-process-gone', () => fail(entry, 'renderer_failed'));
      remote.on('will-prevent-unload', event => event.preventDefault());
      publish({ initialized: true, phase: 'loading' });
      Promise.resolve(toolbar.loadFile(TOOLBAR_FILE)).catch(() => fail(entry, 'toolbar_failed'));
      loadRemote(entry, DOT_URL);
      return entry;
    } catch (error) { dispose(entry); throw error; }
  }
  function show() {
    try {
      if (current && (!active() || current.toolbarContents?.isDestroyed() || current.remoteContents?.isDestroyed())) dispose(current);
      const entry = active() ? current : create();
      if (!entry.attached) {
        hostWindow.contentView.addChildView(entry.view);
        hostWindow.contentView.addChildView(entry.toolbar);
        entry.attached = true;
      }
      entry.layout();
      entry.view.setVisible(true);
      entry.toolbar.setVisible(true);
      publish({ open: true, visible: true });
      entry.remoteContents.focus();
    } catch {
      destroy();
      publish({ phase: 'open_failed', open: false, visible: false, initialized: false });
    }
    return getStatus();
  }
  function reload() { if (active()) runControl(current, 'reload'); return getStatus(); }
  function home() { if (active()) { current.diagnostics.clear(); loadRemote(current, DOT_URL); } return getStatus(); }
  return Object.freeze({ show, hide, destroy, reload, home, getStatus });
}
module.exports = { createOriginalAshController };
