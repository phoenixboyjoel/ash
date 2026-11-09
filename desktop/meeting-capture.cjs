'use strict';

const { ORIGIN, navigationKind } = require('./policy.cjs');
const path = require('node:path');

const GRANT_MS = 30_000;
const BLOB_ID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;

function audioFilename(filename) {
  if (typeof filename !== 'string') return null;
  const match = /^([a-z0-9 _-]{1,100})\.(webm|wav)$/i.exec(filename);
  if (!match || !match[1].trim() || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(match[1].trim())) return null;
  return match[2].toLowerCase();
}

/** Only an owner-clicked local audio recovery Blob may reach a native Save dialog. */
function meetingAudioDownloadAllowed({ initiatorOrigin, pageUrl, url, urlChain, mimeType, filename, hasUserGesture }) {
  const prefix = `blob:${ORIGIN}/`, extension = audioFilename(filename);
  const mimeMatches = extension === 'webm' ? /^audio\/webm(?:;\s*codecs=opus)?$/i.test(mimeType || '')
    : extension === 'wav' && /^audio\/(?:wav|x-wav|wave|vnd\.wave)$/i.test(mimeType || '');
  return !!mimeMatches && initiatorOrigin === ORIGIN && navigationKind(pageUrl) === 'internal' && hasUserGesture === true
    && typeof url === 'string' && url.startsWith(prefix) && BLOB_ID.test(url.slice(prefix.length))
    && Array.isArray(urlChain) && urlChain.length === 1 && urlChain[0] === url;
}

function meetingAudioDialogOptions(filename, downloads, localRoot) {
  const extension = audioFilename(filename);
  if (!extension) throw new Error('invalid_meeting_audio_download');
  const safeDirectory = value => typeof value === 'string' && value.length < 4096 && /^[A-Za-z]:[\\/]/.test(value)
    && path.win32.isAbsolute(value) && !/[\u0000-\u001f\u007f]/.test(value) && !value.slice(2).includes(':') && !/onedrive/i.test(value);
  const directory = safeDirectory(downloads) ? downloads : safeDirectory(localRoot) ? localRoot : null;
  if (!directory) throw new Error('invalid_meeting_audio_destination');
  return { title: 'Save your meeting audio recovery', buttonLabel: 'Save audio',
    defaultPath: path.win32.join(directory, filename), filters: [{ name: extension === 'webm' ? 'WebM audio' : 'WAV audio', extensions: [extension] }],
    properties: ['showOverwriteConfirmation', 'dontAddToRecent'] };
}

/** Native consent belongs only to this app's local main frame, never a remote view. */
function createMeetingCapture({ session, desktopCapturer, screen, dialog, getWindow, isReady,
  platform = process.platform, now = Date.now }) {
  let revision = 0, pending = false, displayGrant = null, microphoneGrant = null;
  function revoke() { ++revision; pending = false; displayGrant = null; microphoneGrant = null; }
  function host() {
    try {
      const window = getWindow();
      return platform === 'win32' && isReady() && window && !window.isDestroyed() && window.isVisible()
        && !window.webContents.isDestroyed() && navigationKind(window.webContents.mainFrame.url) === 'internal' ? window : null;
    } catch { return null; }
  }
  function trusted(contents, details) {
    const window = host();
    return !!window && contents === window.webContents && details?.isMainFrame === true
      && details.securityOrigin === ORIGIN && navigationKind(details.requestingUrl) === 'internal'
      && details.requestingUrl === contents.mainFrame.url;
  }
  const currentGrant = (grant, contents) => !!grant && grant.revision === revision && now() < grant.expiresAt
    && grant.contents === contents && grant.frame === contents.mainFrame;
  const audioOnly = types => Array.isArray(types) && types.length === 1 && types[0] === 'audio';
  const displayAndAudio = types => Array.isArray(types) && types.length === 2
    && types.includes('video') && types.includes('audio');

  // A denied check proceeds to the request handler. Never cache a broad media grant.
  session.setPermissionCheckHandler(() => false);
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (!trusted(contents, details)) { callback(false); return; }
    if (permission === 'media') {
      const allowed = audioOnly(details.mediaTypes) && currentGrant(microphoneGrant, contents);
      if (allowed) microphoneGrant = null;
      callback(allowed); return;
    }
    if (permission !== 'display-capture' || !displayAndAudio(details.mediaTypes) || pending) {
      callback(false); return;
    }
    revoke(); pending = true;
    const acceptedRevision = revision, frame = contents.mainFrame, window = host();
    void (async () => {
      let granted = false;
      try {
        const result = await dialog.showMessageBox(window, { type: 'question', title: 'Record this meeting',
          message: 'Start recording all computer sound?',
          detail: 'This includes meeting audio, notifications and other playing audio. Your microphone is included only if selected in Ash. Ash uses temporary screen access for sound capture and does not save screen video. Make sure everyone in the meeting knows you are recording.',
          buttons: ['Start recording', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true });
        if (result.response === 0 && acceptedRevision === revision && trusted(contents, details)
            && contents.mainFrame === frame) {
          displayGrant = { contents, frame, revision, expiresAt: now() + GRANT_MS };
          granted = true;
        }
      } catch { /* Permission failures stay private and fail closed. */ }
      finally {
        if (acceptedRevision === revision) pending = false;
        try { callback(granted); } catch { revoke(); }
      }
    })();
  });

  session.setDisplayMediaRequestHandler((request, callback) => {
    const window = host(), contents = window?.webContents, grant = displayGrant;
    displayGrant = null; // The native consent can authorize exactly one display request.
    if (!contents || !currentGrant(grant, contents) || request.frame !== contents.mainFrame
        || request.securityOrigin !== ORIGIN || request.userGesture !== true
        || request.audioRequested !== true || request.videoRequested !== true) {
      callback(null); return;
    }
    void (async () => {
      let streams = null;
      try {
        const primaryId = String(screen.getPrimaryDisplay().id);
        const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false });
        const primary = sources.find(source => source.display_id === primaryId);
        if (primary && host() === window && currentGrant(grant, contents) && request.frame === contents.mainFrame) {
          streams = { video: primary, audio: 'loopback' };
          microphoneGrant = { ...grant, expiresAt: now() + GRANT_MS };
        }
      } catch { /* Never substitute another screen or capture when discovery fails. */ }
      try { callback(streams); } catch { revoke(); }
    })();
  });
  return { revoke };
}

module.exports = { createMeetingCapture, GRANT_MS, meetingAudioDownloadAllowed, meetingAudioDialogOptions };
