'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const policy = require('./original-ash-policy.cjs');
test('only exact official HTTPS navigation with standard port and no credentials', () => {
  for (const url of ['https://chatgpt.com/dots','https://auth.openai.com/authorize?state=opaque','https://auth0.openai.com:443/login']) assert.equal(policy.isOfficialNavigation(url),true,url);
  for (const url of ['http://chatgpt.com/dots','https://chatgpt.com.evil.test/','https://evilchatgpt.com/','https://chatgpt.com./','https://user:secret@chatgpt.com/','https://chatgpt.com:9443/','https://accounts.google.com/','javascript:alert(1)','file:///C:/secret','ash-original-control://close','https://127.1/','https://[::ffff:127.0.0.1]/']) assert.equal(policy.isOfficialNavigation(url),false,url);
});
test('private, mapped, link-local, reserved and IPv6 tunnel address ranges fail closed', () => {
  for (const ip of ['127.0.0.1','0.0.0.0','10.1.1.1','172.16.1.1','172.31.255.255','192.168.1.2','169.254.169.254','100.64.1.1','192.0.2.1','198.18.0.1','224.1.2.3','::1','::','fc00::1','fe80::123','::ffff:127.0.0.1','::ffff:c0a8:101','::192.168.1.1','2001:db8::1','2001::1','2002:c0a8:0101::1','not-an-address']) assert.equal(policy.isPublicAddress(ip),false,ip);
  for (const ip of ['1.1.1.1','8.8.8.8','2606:4700:4700::1111','::ffff:8.8.8.8']) assert.equal(policy.isPublicAddress(ip),true,ip);
});
test('resource requests use documented bounded hosts and HTTPS/WSS only', () => {
  for (const url of ['https://chatgpt.com/backend-api/example','wss://ws.chatgpt.com/socket','https://cdn.oaistatic.com/a.js','https://files.oaiusercontent.com/image','https://challenges.cloudflare.com/frame','blob:https://chatgpt.com/random','data:image/png;base64,AA==','about:blank']) assert.equal(policy.requestPolicy(url).allowed,true,url);
  for (const url of ['https://example.com/','https://oaistatic.com.attacker.test/','https://eviloaistatic.com/','wss://127.0.0.1/','https://[::ffff:a00:1]/','https://8.8.8.8/','https://127.1/','https://2130706433/','https://localhost./','https://router.local/','https://host.internal/','https://host.lan/','https://singlelabel/','http://chatgpt.com/','ws://chatgpt.com/','https://chatgpt.com:3048/','file:///C:/secret','blob:https://127.0.0.1/id']) assert.equal(policy.requestPolicy(url).allowed,false,url);
});
test('desktop headers are removed without touching ordinary website credentials', () => {
  assert.deepEqual(policy.stripDesktopHeaders({'X-Ash-Desktop-Access':'local-secret','x-ash-desktop-access':'another','X-Ash-Desktop-Token':'readiness-secret','Cookie':'opaque','Authorization':'opaque','Accept':'text/html'}),{Cookie:'opaque',Authorization:'opaque',Accept:'text/html'});
});
test('toolbar accepts only fixed commands, never parameterized URLs', () => {
  for (const action of ['back','forward','reload','home','browser','close']) assert.equal(policy.toolbarControl('ash-original-control://'+action),action);
  for (const url of ['ash-original-control://browser?url=https://evil.test','ash-original-control://close#x','ash-original-control://close/path','ash-original-control://user@close','ash-original-control://close:8','https://close','ash-original-control://arbitrary','javascript:alert(1)']) assert.equal(policy.toolbarControl(url),null,url);
});

test('provider sign-in notices explain recovery without copying remote data', () => {
  for (const provider of ['google_sign_in','apple_sign_in','microsoft_sign_in']) {
    const notice=policy.signInNotice({kind:'policy_blocked',resourceType:'mainFrame',destination:provider,url:'https://example.test/?secret=private'});
    assert.equal(notice.buttons[0],'Back to sign-in');
    assert.match(notice.detail,/separate sign-ins/);
    assert.doesNotMatch(JSON.stringify(notice),/private|example\.test/);
  }
  for (const diagnostic of [null,{kind:'http_error',resourceType:'mainFrame',destination:'google_sign_in'},
    {kind:'policy_blocked',resourceType:'xhr',destination:'google_sign_in'},
    {kind:'policy_blocked',resourceType:'mainFrame',destination:'constructor'},
    {kind:'policy_blocked',resourceType:'mainFrame',destination:'other'}]) assert.equal(policy.signInNotice(diagnostic),null);
});
