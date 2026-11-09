'use strict';
const { isIP } = require('node:net');
const DOT_URL = 'https://chatgpt.com/dots';
const PARTITION = 'persist:ash-original-dot';
const NAVIGATION_HOSTS = new Set(['chatgpt.com', 'auth.openai.com', 'auth0.openai.com']);
// Resource domains are a deliberately narrow subset of OpenAI's published network allowlist.
// https://help.openai.com/en/articles/9247338-network-recommendations-for-chatgpt-errors-on-web-and-apps
const RESOURCE_SUFFIXES = ['chatgpt.com', 'auth.openai.com', 'oaistatic.com', 'oaiusercontent.com', 'oaistatsig.com'];
const RESOURCE_HOSTS = new Set(['auth0.openai.com','cdn.openaimerge.com','cdn.platform.openai.com','challenges.cloudflare.com',
  'cdn.workos.com','forwarder.workos.com','frontend-apps-multi-region.workos.com','images.workoscdn.com','setup.workos.com','workos.imgix.net']);
const CONTROLS = new Set(['back','forward','reload','home','browser','close']);
function normalizedHost(value) { return String(value || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, ''); }
function publicIPv4(value) {
  const p = value.split('.').map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a,b,c] = p;
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || (b === 0 && [0,2].includes(c)))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
}
function ipv6Words(value) {
  let text = value;
  if (text.includes('.')) {
    const cut = text.lastIndexOf(':'); const p = text.slice(cut + 1).split('.').map(Number);
    text = text.slice(0, cut + 1) + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
  }
  const halves = text.split('::'); const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  return (halves.length === 2 ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left).map(x => parseInt(x, 16));
}
function isPublicAddress(value) {
  const host = normalizedHost(value); const family = isIP(host);
  if (family === 4) return publicIPv4(host);
  if (family !== 6) return false;
  const words = ipv6Words(host);
  if (words.slice(0,5).every(n => n === 0) && [0,0xffff].includes(words[5])) {
    return publicIPv4([words[6] >> 8, words[6] & 255, words[7] >> 8, words[7] & 255].join('.'));
  }
  if ((words[0] & 0xe000) !== 0x2000) return false;
  if (words[0] === 0x2001 && [0,0xdb8].includes(words[1])) return false;
  if (words[0] === 0x2002) return publicIPv4([words[1] >> 8,words[1] & 255,words[2] >> 8,words[2] & 255].join('.'));
  return true;
}
function isPublicHostname(value) {
  const host = normalizedHost(value);
  if (isIP(host)) return isPublicAddress(host);
  return !!host && host.includes('.') && !/[^a-z0-9.-]/.test(host) && !host.includes('..') &&
    !/(^|\.)(localhost|local|internal|home|lan|invalid|test|onion)$/.test(host);
}
function parseSecureUrl(value, websocket = false) {
  try {
    const url = new URL(value);
    if (!['https:', ...(websocket ? ['wss:'] : [])].includes(url.protocol) || url.username || url.password || (url.port && url.port !== '443') || !isPublicHostname(url.hostname)) return null;
    return url;
  } catch { return null; }
}
function isOfficialNavigation(value) {
  const url = parseSecureUrl(value);
  return !!url && NAVIGATION_HOSTS.has(url.hostname.toLowerCase());
}
function allowedResourceHost(value) {
  const host = normalizedHost(value);
  return !isIP(host) && (RESOURCE_HOSTS.has(host) || RESOURCE_SUFFIXES.some(base => host === base || host.endsWith('.' + base)));
}
function requestPolicy(value) {
  if (value === 'about:blank') return { allowed: true, hostname: null };
  if (typeof value === 'string' && value.startsWith('data:')) return { allowed: true, hostname: null };
  if (typeof value === 'string' && value.startsWith('blob:')) {
    const inner = parseSecureUrl(value.slice(5));
    return { allowed: !!inner && allowedResourceHost(inner.hostname), hostname: inner ? normalizedHost(inner.hostname) : null };
  }
  const url = parseSecureUrl(value, true);
  return { allowed: !!url && allowedResourceHost(url.hostname), hostname: url ? normalizedHost(url.hostname) : null };
}
function stripDesktopHeaders(headers) {
  return Object.fromEntries(Object.entries(headers || {}).filter(([key]) => !['x-ash-desktop-access', 'x-ash-desktop-token'].includes(key.toLowerCase())));
}
function toolbarControl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'ash-original-control:' && CONTROLS.has(url.hostname) && !url.username && !url.password &&
      !url.port && !url.search && !url.hash && ['', '/'].includes(url.pathname) ? url.hostname : null;
  } catch { return null; }
}
function signInNotice(diagnostic) {
  if (diagnostic?.kind !== 'policy_blocked' || !['mainFrame', 'popup'].includes(diagnostic.resourceType)) return null;
  const providers = { google_sign_in: 'Google', apple_sign_in: 'Apple', microsoft_sign_in: 'Microsoft' };
  if (!Object.hasOwn(providers, diagnostic.destination)) return null;
  const provider = providers[diagnostic.destination];
  return { type: 'info', title: `${provider} sign-in`,
    message: `${provider} sign-in cannot finish inside ASH.`,
    detail: 'Return to the sign-in page to try email sign-in if your ChatGPT account supports it, or open your original Ash in your browser. Your browser and this ASH view have separate sign-ins.',
    buttons: ['Back to sign-in', 'Open in browser', 'Back to workspace'], defaultId: 0, cancelId: 2, noLink: true };
}
module.exports = { DOT_URL, PARTITION, isPublicAddress, isPublicHostname, isOfficialNavigation, requestPolicy, stripDesktopHeaders, toolbarControl, signInNotice };
