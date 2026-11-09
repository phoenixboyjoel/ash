'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMeetingCapture, GRANT_MS, meetingAudioDownloadAllowed, meetingAudioDialogOptions } = require('./meeting-capture.cjs');
const { ORIGIN } = require('./policy.cjs');

function fixture(options = {}) {
  let time = 1_000, ready = true, visible = true, destroyed = false, response = 0;
  const session = {}, dialogs = [], captures = [];
  session.setPermissionCheckHandler = handler => { session.check = handler; };
  session.setPermissionRequestHandler = handler => { session.request = handler; };
  session.setDisplayMediaRequestHandler = handler => { session.display = handler; };
  const contents = { mainFrame: { url: `${ORIGIN}/daybook` }, isDestroyed: () => destroyed };
  const window = { webContents: contents, isDestroyed: () => destroyed, isVisible: () => visible };
  const source = { id: 'screen:1:0', display_id: '7', name: 'Screen 1' };
  const controller = createMeetingCapture({ session, getWindow: () => window, isReady: () => ready,
    platform: options.platform || 'win32', now: () => time,
    screen: { getPrimaryDisplay: () => ({ id: 7 }) },
    desktopCapturer: { getSources: async args => { captures.push(args); return options.sources ? options.sources() : [source]; } },
    dialog: { showMessageBox: async (host, args) => { dialogs.push({ host, args }); return options.dialog ? options.dialog() : { response }; } } });
  const details = extra => ({ isMainFrame: true, requestingUrl: contents.mainFrame.url, securityOrigin: ORIGIN, mediaTypes: ['video', 'audio'], ...extra });
  const permission = (name = 'display-capture', extra = {}, sender = contents) => new Promise(resolve => session.request(sender, name, resolve, details(extra)));
  const display = extra => new Promise(resolve => session.display({ frame: contents.mainFrame, securityOrigin: ORIGIN, userGesture: true,
    videoRequested: true, audioRequested: true, ...extra }, resolve));
  const microphone = extra => permission('media', { mediaTypes: ['audio'], ...extra });
  return { controller, session, window, contents, source, dialogs, captures, permission, display, microphone,
    advance: ms => { time += ms; }, setReady: value => { ready = value; }, setVisible: value => { visible = value; },
    setDestroyed: value => { destroyed = value; }, cancel: () => { response = 1; } };
}
function deferred() { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; }

test('audio recovery downloads require a trusted unredirected local Blob, owner gesture and matching safe WebM/WAV type', () => {
  const url = `blob:${ORIGIN}/12345678-1234-1234-1234-123456789abc`;
  const input = { initiatorOrigin: ORIGIN, pageUrl: `${ORIGIN}/daybook`, url, urlChain: [url],
    hasUserGesture: true, filename: 'Meeting 01.webm', mimeType: 'audio/webm' };
  assert.equal(meetingAudioDownloadAllowed(input), true);
  assert.equal(meetingAudioDownloadAllowed({ ...input, mimeType: 'audio/webm;codecs=opus' }), true);
  for (const mimeType of ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave'])
    assert.equal(meetingAudioDownloadAllowed({ ...input, filename: 'Meeting.wav', mimeType }), true);
  for (const patch of [{ initiatorOrigin: 'https://chatgpt.com' }, { pageUrl: 'https://chatgpt.com' },
    { hasUserGesture: false }, { url: 'https://example.com/meeting.webm' }, { url: url + '?x=1' },
    { urlChain: [url, 'https://example.com'] }, { urlChain: [] }, { mimeType: '' },
    { mimeType: 'video/webm' }, { mimeType: 'application/octet-stream' }, { mimeType: 'audio/wav' },
    { filename: 'meeting.mp3', mimeType: 'audio/mpeg' }, { filename: 'meeting.exe' }, { filename: 'meeting.webm.exe' },
    { filename: '../meeting.webm' }, { filename: 'C:\\meeting.webm' }, { filename: 'a:meeting.webm' },
    { filename: 'meeting\n.webm' }, { filename: 'a'.repeat(101) + '.webm' }, { filename: 'CON.webm' },
    { filename: '  .webm' }, { filename: 'Lpt1.wav', mimeType: 'audio/wav' }])
    assert.equal(meetingAudioDownloadAllowed({ ...input, ...patch }), false, JSON.stringify(patch));
});

test('recovery Save dialog has only the matching audio filter and a local default outside OneDrive', () => {
  const local = 'C:/Users/owner/AppData/Local/ASH';
  const options = meetingAudioDialogOptions('Meeting.webm', 'C:/Downloads', local);
  assert.equal(options.defaultPath, 'C:\\Downloads\\Meeting.webm');
  assert.deepEqual(options.filters, [{ name: 'WebM audio', extensions: ['webm'] }]);
  assert.ok(options.properties.includes('showOverwriteConfirmation'));
  for (const downloads of ['C:/Users/owner/OneDrive/Downloads', 'C:/Users/owner/OneDrive - Studio/Downloads', '\\\\server\\share', '../Downloads'])
    assert.equal(meetingAudioDialogOptions('Meeting.wav', downloads, local).defaultPath, 'C:\\Users\\owner\\AppData\\Local\\ASH\\Meeting.wav');
  assert.throws(() => meetingAudioDialogOptions('meeting.exe', 'C:/Downloads', local));
  assert.throws(() => meetingAudioDialogOptions('Meeting.wav', 'C:/OneDrive', 'C:/OneDrive - Studio/ASH'));
});

test('explicit native consent grants one primary-screen loopback request without thumbnails or muted playback', async () => {
  const f = fixture();
  assert.equal(f.session.check(f.contents, 'display-capture', ORIGIN, {}), false);
  assert.equal(await f.permission(), true);
  assert.equal(f.dialogs.length, 1); assert.equal(f.dialogs[0].host, f.window);
  assert.equal(f.dialogs[0].args.cancelId, 1); assert.equal(f.dialogs[0].args.defaultId, 1);
  assert.match(f.dialogs[0].args.detail, /all|notifications/);
  assert.deepEqual(await f.display(), { video: f.source, audio: 'loopback' });
  assert.deepEqual(f.captures, [{ types: ['screen'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false }]);
  assert.equal(await f.display(), null);
});

test('other contents, origins, subframes, media combinations, platform and unavailable windows stay denied', async () => {
  const cases = [
    f => f.permission('display-capture', {}, { ...f.contents }),
    f => f.permission('display-capture', { isMainFrame: false }),
    f => f.permission('display-capture', { securityOrigin: 'https://chatgpt.com' }),
    f => f.permission('display-capture', { requestingUrl: 'http://localhost:3048/daybook' }),
    f => f.permission('display-capture', { requestingUrl: `${ORIGIN}/elsewhere` }),
    f => f.permission('display-capture', { mediaTypes: ['video'] }),
    f => f.permission('display-capture', { mediaTypes: ['audio'] }),
    f => f.permission('display-capture', { mediaTypes: ['audio', 'video', 'audio'] }),
    f => f.permission('media', { mediaTypes: [] }),
    f => f.permission('notifications'),
    f => { f.setVisible(false); return f.permission(); },
    f => { f.setReady(false); return f.permission(); },
    f => { f.setDestroyed(true); return f.permission(); },
  ];
  for (const run of cases) { const f = fixture(); assert.equal(await run(f), false); assert.equal(f.dialogs.length, 0); }
  const mac = fixture({ platform: 'darwin' }); assert.equal(await mac.permission(), false); assert.equal(mac.dialogs.length, 0);
});

test('a display request needs both native consent and its original user gesture and exact frame', async () => {
  const missing = fixture(); assert.equal(await missing.display(), null); assert.equal(missing.captures.length, 0);
  for (const patch of [{ userGesture: false }, { frame: null }, { frame: { url: `${ORIGIN}/daybook` } },
    { securityOrigin: `${ORIGIN}/` }, { audioRequested: false }, { videoRequested: false }]) {
    const f = fixture(); assert.equal(await f.permission(), true);
    assert.equal(await f.display(patch), null); assert.equal(f.captures.length, 0);
    assert.equal(await f.display(), null);
  }
});

test('canceled and expired native consent cannot start capture', async () => {
  const canceled = fixture(); canceled.cancel(); assert.equal(await canceled.permission(), false);
  assert.equal(await canceled.display(), null); assert.equal(canceled.captures.length, 0);
  const expired = fixture(); assert.equal(await expired.permission(), true); expired.advance(GRANT_MS);
  assert.equal(await expired.display(), null); assert.equal(expired.captures.length, 0);
});

test('microphone is audio-only, one-use, expires, and exists only after successful display approval', async () => {
  const f = fixture(); assert.equal(await f.microphone(), false);
  assert.equal(await f.permission(), true); assert.equal(await f.microphone(), false);
  assert.ok(await f.display());
  for (const mediaTypes of [undefined, [], ['video'], ['audio', 'video'], ['audio', 'audio']]) {
    assert.equal(await f.microphone({ mediaTypes }), false);
  }
  assert.equal(await f.microphone({ isMainFrame: false }), false);
  assert.equal(await f.microphone(), true); assert.equal(await f.microphone(), false);
  assert.equal(f.session.check(f.contents, 'media', ORIGIN, { mediaType: 'audio' }), false);
  const expired = fixture(); await expired.permission(); await expired.display(); expired.advance(GRANT_MS);
  assert.equal(await expired.microphone(), false);
});

test('navigation, shutdown or hiding during native consent revoke the pending result', async () => {
  for (const mutate of [f => f.controller.revoke(), f => f.setReady(false), f => f.setVisible(false),
    f => { f.contents.mainFrame = { url: `${ORIGIN}/daybook` }; }]) {
    const waiting = deferred(), f = fixture({ dialog: () => waiting.promise });
    const permission = f.permission(); assert.equal(await f.permission(), false);
    mutate(f); waiting.resolve({ response: 0 }); assert.equal(await permission, false);
    assert.equal(await f.display(), null);
  }
});

test('source failure or missing primary screen never falls back to another screen or grants microphone', async () => {
  for (const sources of [() => [{ id: 'screen:2:0', display_id: '8' }], () => { throw new Error('private source details'); }]) {
    const f = fixture({ sources }); assert.equal(await f.permission(), true);
    assert.equal(await f.display(), null); assert.equal(await f.microphone(), false);
  }
});

test('navigation while sources are being enumerated cannot receive a captured stream', async () => {
  const waiting = deferred(), f = fixture({ sources: () => waiting.promise });
  assert.equal(await f.permission(), true); const capture = f.display();
  f.controller.revoke(); waiting.resolve([f.source]);
  assert.equal(await capture, null); assert.equal(await f.microphone(), false);
});

test('a new permission attempt revokes an unused microphone grant from the earlier recording', async () => {
  const f = fixture(); await f.permission(); await f.display();
  f.cancel(); assert.equal(await f.permission(), false); assert.equal(await f.microphone(), false);
});
