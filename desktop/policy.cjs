'use strict';

const path = require('node:path');
const net = require('node:net');
const http = require('node:http');

const ORIGIN = 'http://127.0.0.1:3048';
const HOST = '127.0.0.1';
const PORT = 3048;
const APP_ID = 'com.phoenixfeather.ash';
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const INVALID_URL_TEXT = /[\u0000-\u0020\u007f\\]|%(?:0[0-9a-f]|1[0-9a-f]|7f|5c)/i;

function safeUrl(value) {
  if (typeof value !== 'string' || value.length > 8192 || INVALID_URL_TEXT.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url;
  } catch { return null; }
}

function navigationKind(value) {
  const url = safeUrl(value);
  if (!url) return 'blocked';
  if (url.origin === ORIGIN && url.protocol === 'http:') return /^http:\/\/127\.0\.0\.1:3048(?:[/?#]|$)/.test(value) ? 'internal' : 'blocked';
  if (url.protocol === 'codex:' && url.hostname === 'threads' && !url.port && !url.search && !url.hash
    && UUID.test(url.pathname.slice(1)) && url.pathname === `/${url.pathname.slice(1)}`) return 'external';
  if (['http:', 'https:'].includes(url.protocol) && url.hostname && !['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(url.hostname)
    && !url.hostname.endsWith('.localhost') && !/^127\./.test(url.hostname)) return 'external';
  return 'blocked';
}

function absoluteWindowsPath(value) {
  return typeof value === 'string' && value.length < 4096 && !/[\u0000-\u001f\u007f]/.test(value)
    && /^[A-Za-z]:[\\/]/.test(value) && path.win32.isAbsolute(value)
    && !value.startsWith('\\\\') && !value.includes('://') && !value.slice(2).includes(':');
}

function launchOptions(argv) {
  const args = Array.isArray(argv) ? argv : [];
  return { background: args.includes('--background'), enableAutostart: args.includes('--enable-autostart') };
}

function loginItemEnabled(settings, executable) {
  // On Windows, openAtLogin compares the full path + args command at the
  // AppUserModelID Run value. launchItems.args is Chromium GetArgs(), which
  // excludes switches such as --background; it is not the full command line.
  return settings?.openAtLogin === true && Array.isArray(settings.launchItems)
    && settings.launchItems.some(item => item?.name === APP_ID && item.scope === 'user' && item.enabled === true
      && typeof item.path === 'string' && path.win32.normalize(item.path).toLowerCase() === path.win32.normalize(executable).toLowerCase()
      && Array.isArray(item.args) && item.args.length === 0);
}

// Only the organizer's JSON Blob export may leave the renderer, always through a save dialog.
function organizerExportAllowed({ initiatorOrigin, pageUrl, url, urlChain, mimeType, filename, hasUserGesture }) {
  const prefix = `blob:${ORIGIN}/`;
  return initiatorOrigin === ORIGIN && navigationKind(pageUrl) === 'internal' && hasUserGesture === true
    && typeof url === 'string' && url.startsWith(prefix) && UUID.test(url.slice(prefix.length))
    && Array.isArray(urlChain) && urlChain.length === 1 && urlChain[0] === url
    && mimeType === 'application/json' && typeof filename === 'string'
    && /^daybook-\d{4}-\d{2}-\d{2}\.json$/.test(filename);
}

function exportDialogOptions(filename, downloads, localRoot) {
  if (!/^daybook-\d{4}-\d{2}-\d{2}\.json$/.test(filename)) throw new Error('invalid_export');
  const safeDirectory = value => absoluteWindowsPath(value) && !/onedrive/i.test(value);
  const directory = safeDirectory(downloads) ? downloads : safeDirectory(localRoot) ? localRoot : null;
  if (!directory) throw new Error('invalid_export_destination');
  return { title: 'Save your organizer export', buttonLabel: 'Save export',
    defaultPath: path.win32.join(directory, filename), filters: [{ name: 'Organizer JSON', extensions: ['json'] }],
    properties: ['showOverwriteConfirmation', 'dontAddToRecent'] };
}

function validateProfile(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join('|') !== 'environmentModule|version|workingDirectory'
    || value.version !== 1 || !absoluteWindowsPath(value.environmentModule) || !absoluteWindowsPath(value.workingDirectory)
    || !/\.mjs$/i.test(value.environmentModule)) throw new Error('profile_invalid');
  return { version: 1, environmentModule: path.win32.normalize(value.environmentModule), workingDirectory: path.win32.normalize(value.workingDirectory) };
}

function desktopRequestHeaders(details, { token, webContentsId, mainFrame, ready } = {}) {
  // This capability belongs to the native app, never to renderer JavaScript.
  // Strip it even on redirects/outbound requests before considering injection.
  const headers = Object.fromEntries(Object.entries(details.requestHeaders || {})
    .filter(([key]) => key.toLowerCase() !== 'x-ash-desktop-access'));
  const url = safeUrl(details.url);
  const origin = Object.entries(headers).find(([key]) => key.toLowerCase() === 'origin')?.[1];
  const fetchSite = Object.entries(headers).find(([key]) => key.toLowerCase() === 'sec-fetch-site')?.[1];
  if (ready === true && /^[a-f\d]{64}$/.test(token || '') && Number.isInteger(webContentsId)
    && details.webContentsId === webContentsId && mainFrame && details.frame === mainFrame
    && navigationKind(mainFrame.url) === 'internal' && details.initiatorOrigin === ORIGIN
    && details.resourceType === 'xhr' && url?.origin === ORIGIN && url.pathname.startsWith('/api/')
    && navigationKind(details.url) === 'internal' && (!origin || origin === ORIGIN) && fetchSite !== 'cross-site') {
    headers['x-ash-desktop-access'] = token;
  }
  return headers;
}

function backendEnvironment(personalEnv, launchToken, accessToken) {
  if (!personalEnv || typeof personalEnv !== 'object' || Array.isArray(personalEnv)
    || !/^[a-f\d]{64}$/.test(launchToken)) throw new Error('profile_invalid');
  const env = {};
  for (const [key, value] of Object.entries(personalEnv)) {
    if (typeof value !== 'string' || /[=\0]/.test(key) || value.includes('\0')) throw new Error('profile_invalid');
    env[key] = value;
  }
  // These can inject code or change the bundled Node runtime before the application starts.
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE', 'NEXT_MANUAL_SIG_HANDLE', 'NODE_TLS_REJECT_UNAUTHORIZED']) delete env[key];
  // A saved/inherited capability must never survive a new native launch.
  delete env.ASH_DESKTOP_ACCESS_TOKEN;
  if (accessToken !== undefined) {
    if (!/^[a-f\d]{64}$/.test(accessToken) || accessToken === launchToken) throw new Error('profile_invalid');
    env.ASH_DESKTOP_ACCESS_TOKEN = accessToken;
  }
  return { ...env, NODE_ENV: 'production', ASH_DESKTOP_RUNTIME: '1', ASH_DESKTOP_LAUNCH_TOKEN: launchToken,
    HOSTNAME: HOST, PORT: String(PORT), APP_URL: ORIGIN, NEXT_TELEMETRY_DISABLED: '1' };
}

function portAvailable(host = HOST, port = PORT) {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen({ host, port, exclusive: true }, () => probe.close(() => resolve(true)));
  });
}

function probeReadiness(token, origin = ORIGIN, timeout = 1500) {
  return new Promise(resolve => {
    let complete = false;
    const finish = value => { if (!complete) { complete = true; resolve(value); } };
    const req = http.get(`${origin}/api/desktop/ready`, { headers: { 'x-ash-desktop-token': token, Accept: 'application/json' } }, response => {
      if (response.statusCode !== 200 || !String(response.headers['content-type'] || '').includes('application/json')) {
        response.resume(); finish(false); return;
      }
      const chunks = []; let size = 0;
      response.on('data', chunk => { size += chunk.length; if (size > 2048) { response.destroy(); finish(false); } else chunks.push(chunk); });
      response.on('error', () => finish(false));
      response.on('end', () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          finish(value?.ready === true && value.app === 'ash-desktop' && value.launchToken === token);
        } catch { finish(false); }
      });
    });
    req.setTimeout(timeout, () => { req.destroy(); finish(false); });
    req.on('error', () => finish(false));
  });
}

const MESSAGES = {
  profile_missing: 'Ash needs the location of your existing workspace. Choose its folder to reconnect your saved information.',
  profile_invalid: 'Ash’s saved workspace settings could not be read. Choose your existing workspace to repair the connection.',
  profile_root_unavailable: 'Windows could not provide a usable location for Ash’s settings. Try opening Ash again after signing in.',
  profile_root_conflict: 'Ash found more than one saved workspace location. Choose the existing workspace you want to open.',
  workspace_unavailable: 'Your saved workspace is temporarily unavailable. Check that its drive is connected, then try again.',
  environment_invalid: 'Ash could not load the settings in that workspace. Your saved information has not been changed.',
  database_missing: 'Ash could not find the existing database in that workspace. Check its drive or choose the correct workspace folder.',
  database_invalid: 'That folder does not contain a usable existing Ash database. Choose the folder containing your saved workspace.',
  profile_save_failed: 'Ash could not save the workspace connection. Check that your Windows settings folder is writable, then try again.',
  profile_write_failed: 'Ash could not save the workspace connection. Check that your Windows settings folder is writable, then try again.',
  resources_missing: 'Some Ash application files are missing. Reinstall Ash to restore them; your saved information is kept separately.',
  port_in_use: 'Another copy of Ash or its earlier preview is already running. Close that copy before opening this one. Ash has left it untouched.',
  backend_start_failed: 'Ash could not start its background connection. You can try again. Your saved information has not been changed.',
  backend_stopped: 'Ash’s background connection stopped. You can try opening it again. A change that was still saving may need its outcome checked.',
  page_failed: 'Ash could not open its workspace window. You can try again.',
  autostart_failed: 'Windows did not confirm Ash’s automatic startup setting. Ash can still run now. Open Ash manually after signing in until this setting is fixed.',
};
function errorMessage(code) { return MESSAGES[code] || MESSAGES.backend_start_failed; }
function safeLogEvent(event, code) {
  const allowed = new Set(['starting', 'ready', 'background_ready', 'hidden', 'opened', 'quitting', 'stopped', 'failed', 'external_link_blocked', 'autostart_enabled', 'autostart_disabled', 'profile']);
  const diagnosticCodes = new Set(['profile_primary', 'profile_recovered', 'profile_retry', 'profile_primary_loaded', 'profile_restore_started',
    'profile_restored', 'workspace_waiting', 'profile_backup_saved', 'profile_backup_failed', 'profile_reconnected',
    'profile_os_query_succeeded', 'profile_os_query_failed', 'profile_os_query_unavailable',
    'profile_root_known_folder', 'profile_root_home_fallback', 'profile_root_environment', 'profile_root_roaming', 'profile_root_stable_home',
    'profile_pointers_both', 'profile_pointers_primary_only', 'profile_pointers_last_good_only', 'profile_pointers_missing']);
  return JSON.stringify({ at: new Date().toISOString(), event: allowed.has(event) ? event : 'failed',
    ...(Object.hasOwn(MESSAGES, code) || diagnosticCodes.has(code) ? { code } : {}) }) + '\n';
}

module.exports = { ORIGIN, HOST, PORT, APP_ID, navigationKind, organizerExportAllowed, exportDialogOptions, validateProfile, desktopRequestHeaders, backendEnvironment, portAvailable, probeReadiness, errorMessage, safeLogEvent, launchOptions, loginItemEnabled };
