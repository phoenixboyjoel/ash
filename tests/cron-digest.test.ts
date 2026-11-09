import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { GET, POST } from '../src/app/api/cron/digest/route';

const saved = { ...process.env };
const secret = 'test-cron-secret-at-least-24-characters';
const originalFetch = globalThis.fetch;
let providerCalls = 0;

before(() => {
  Object.assign(process.env, {
    CRON_SECRET: secret,
    SCHEDULER_ENABLED: 'false',
    APP_URL: 'https://organizer.example.test',
    TWILIO_ACCOUNT_SID: `AC${'1'.repeat(32)}`,
    TWILIO_AUTH_TOKEN: 'test-only-token',
    TWILIO_PHONE_NUMBER: '+15555550101',
    // Any attempt to consult storage fails before it can open a real database.
    DATABASE_URL: 'blocked://must-not-open-storage',
  });
  globalThis.fetch = async () => { providerCalls++; throw new Error('No provider request is allowed in these tests.'); };
});
after(() => {
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

function request(token: string | null = secret) {
  return new Request('https://organizer.example.test/api/cron/digest', { headers: token === null ? {} : { Authorization: `Bearer ${token}` } });
}

test('valid cron authorization cannot enable SMS when its independent switch is absent or false', async () => {
  for (const value of [undefined, '', 'false', 'TRUE', '1', 'yes']) {
    if (value === undefined) delete process.env.SCHEDULER_ENABLED;
    else process.env.SCHEDULER_ENABLED = value;
    for (const handler of [GET, POST]) {
      const response = await handler(request());
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { state: 'disabled' });
    }
  }
  assert.equal(providerCalls, 0);
});

test('disabled SMS returns before consulting invalid provider configuration or storage', async () => {
  process.env.SCHEDULER_ENABLED = 'false';
  process.env.APP_URL = 'not-a-valid-provider-url';
  const response = await GET(request());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { state: 'disabled' });
  assert.equal(providerCalls, 0);
  process.env.APP_URL = 'https://organizer.example.test';
});

test('the disabled response never bypasses cron authentication', async () => {
  process.env.SCHEDULER_ENABLED = 'false';
  assert.equal((await GET(request(null))).status, 401);
  assert.equal((await POST(request('incorrect-secret'))).status, 401);
  delete process.env.CRON_SECRET;
  assert.equal((await GET(request())).status, 503);
  process.env.CRON_SECRET = 'too-short';
  assert.equal((await POST(request())).status, 503);
  process.env.CRON_SECRET = secret;
  assert.equal(providerCalls, 0);
});

test('explicitly enabled SMS still fails honestly when transport credentials are missing', async () => {
  process.env.SCHEDULER_ENABLED = 'true';
  delete process.env.TWILIO_AUTH_TOKEN;
  const response = await POST(request());
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /SMS is not configured/);
  assert.equal(providerCalls, 0);
});
