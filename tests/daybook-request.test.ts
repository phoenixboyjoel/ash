import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDaybookRequest, DAYBOOK_REQUEST_TIMEOUT_MS, RequestError } from '../src/lib/daybook-request';

function clock() {
  let nextId = 0;
  const timers = new Map<number, () => void>();
  const delays: number[] = [];
  return {
    delays,
    get pending() { return timers.size; },
    schedule(callback: () => void, milliseconds: number) {
      const id = ++nextId; timers.set(id, callback); delays.push(milliseconds);
      return () => { timers.delete(id); };
    },
    expire() { for (const callback of [...timers.values()]) callback(); },
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const isTimeout = (error: unknown) => error instanceof RequestError && error.status === 0
  && error.message === 'ASH took too long to respond. Please try again.';
const isCancelled = (error: unknown) => error instanceof DOMException && error.name === 'AbortError';

test('deadline settles a never-ending header request, aborts fetch and clears its timer', async () => {
  const timer = clock(); let signal!: AbortSignal;
  const request = createDaybookRequest({ schedule: timer.schedule, fetch: async (_url, init) => {
    signal = init!.signal!; return new Promise<Response>(() => {});
  } });
  const pending = request('/api/daybook/status');
  const result = assert.rejects(pending, isTimeout);
  assert.equal(signal.aborted, false); assert.deepEqual(timer.delays, [DAYBOOK_REQUEST_TIMEOUT_MS]);
  timer.expire(); await result;
  assert.equal(signal.aborted, true); assert.equal(timer.pending, 0);
});

test('the same deadline includes a response body that never settles or honors abort', async () => {
  const timer = clock(); const reading = deferred<void>(); let signal!: AbortSignal;
  const request = createDaybookRequest({ schedule: timer.schedule, timeoutMs: 75, fetch: async (_url, init) => {
    signal = init!.signal!;
    return { ok: true, status: 200, json: () => { reading.resolve(); return new Promise(() => {}); } } as Response;
  } });
  const pending = request('/api/daybook'); const result = assert.rejects(pending, isTimeout);
  await reading.promise; assert.deepEqual(timer.delays, [75]); timer.expire(); await result;
  assert.equal(signal.aborted, true); assert.equal(timer.pending, 0);
});

test('caller cancellation settles stalled headers and bodies immediately and cleans up', async () => {
  for (const phase of ['headers', 'body']) {
    const timer = clock(); const controller = new AbortController(); const reading = deferred<void>(); let signal!: AbortSignal;
    const request = createDaybookRequest({ schedule: timer.schedule, fetch: async (_url, init) => {
      signal = init!.signal!;
      if (phase === 'headers') return new Promise<Response>(() => {});
      return { ok: true, status: 200, json: () => { reading.resolve(); return new Promise(() => {}); } } as Response;
    } });
    const pending = request('/api/daybook', { signal: controller.signal }); const result = assert.rejects(pending, isCancelled);
    if (phase === 'body') await reading.promise;
    controller.abort(new Error('Private caller detail')); await result;
    assert.equal(signal.aborted, true); assert.equal(timer.pending, 0);
  }
});

test('an already-cancelled caller does not fetch or create a timer', async () => {
  const timer = clock(); const controller = new AbortController(); controller.abort(); let calls = 0;
  const request = createDaybookRequest({ schedule: timer.schedule, fetch: async () => { calls++; return Response.json({}); } });
  await assert.rejects(request('/api/daybook', { signal: controller.signal }), isCancelled);
  assert.equal(calls, 0); assert.equal(timer.pending, 0); assert.deepEqual(timer.delays, []);
});

test('a request recovers after timeout and safely consumes a late rejection from the previous request', async () => {
  const timer = clock(); const first = deferred<Response>(); let calls = 0;
  const request = createDaybookRequest({ schedule: timer.schedule, fetch: async () => {
    return ++calls === 1 ? first.promise : Response.json({ fetchedAt: 'fresh' });
  } });
  const pending = request('/api/daybook'); const result = assert.rejects(pending, isTimeout);
  timer.expire(); await result;
  assert.deepEqual(await request('/api/daybook'), { fetchedAt: 'fresh' });
  first.reject(new Error('Late private transport details'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timer.pending, 0); assert.equal(calls, 2);
});

test('safe HTTP errors retain status and plain API messages, while HTML and malformed responses use a fallback', async () => {
  const responses = [
    Response.json({ error: 'Sign in to continue.' }, { status: 401 }),
    new Response('<html>Private proxy diagnostics</html>', { status: 502 }),
    Response.json({ error: '<script>private</script>' }, { status: 503 }),
    Response.json({ error: 'x'.repeat(501) }, { status: 400 }),
  ];
  for (const [index, response] of responses.entries()) {
    const timer = clock(); const request = createDaybookRequest({ schedule: timer.schedule, fetch: async () => response });
    await assert.rejects(request('/api/daybook'), error => error instanceof RequestError && error.status === response.status
      && error.message === (index === 0 ? 'Sign in to continue.' : 'This view could not be loaded. Please try again.'));
    assert.equal(timer.pending, 0);
  }
});

test('network errors and invalid success JSON are sanitized failures, never a successful null response', async () => {
  for (const fetch of [
    async () => { throw new Error('https://private.invalid/?token=secret'); },
    async () => new Response('private malformed JSON', { status: 200 }),
  ]) {
    const timer = clock(); const request = createDaybookRequest({ schedule: timer.schedule, fetch });
    await assert.rejects(request('/api/daybook'), error => error instanceof RequestError && error.status === 0
      && error.message === 'This view could not be loaded. Please try again.');
    assert.equal(timer.pending, 0);
  }
});

test('successful requests retain caller options and Headers, disable caching and remove cancellation listeners', async () => {
  const timer = clock(); const controller = new AbortController(); let signal!: AbortSignal;
  const request = createDaybookRequest({ schedule: timer.schedule, fetch: async (url, init) => {
    assert.equal(url, '/api/daybook'); assert.equal(init!.method, 'POST'); assert.equal(init!.body, '{}');
    assert.equal(init!.cache, 'no-store'); assert.equal(init!.credentials, 'same-origin');
    const headers = new Headers(init!.headers);
    assert.equal(headers.get('X-View'), 'overview'); assert.equal(headers.get('Content-Type'), 'application/custom+json');
    signal = init!.signal!; return Response.json({ ok: true });
  } });
  assert.deepEqual(await request('/api/daybook', { method: 'POST', body: '{}', cache: 'force-cache', credentials: 'same-origin',
    headers: new Headers({ 'X-View': 'overview', 'Content-Type': 'application/custom+json' }), signal: controller.signal }), { ok: true });
  assert.equal(timer.pending, 0); controller.abort(); assert.equal(signal.aborted, false);
});
