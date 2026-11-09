export const DAYBOOK_REQUEST_TIMEOUT_MS = 45_000;

const unavailable = 'This view could not be loaded. Please try again.';
const timedOut = 'ASH took too long to respond. Please try again.';

export class RequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'RequestError';
  }
}

interface RequestDependencies {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  /** Returns a function that cancels the timer. */
  schedule?: (callback: () => void, milliseconds: number) => () => void;
}

function responseError(body: unknown): string {
  if (!body || typeof body !== 'object' || !('error' in body)) return unavailable;
  const message = body.error;
  // The owner API supplies plain-text errors. Never display an HTML error page or an unbounded dump.
  return typeof message === 'string' && message.trim().length > 0 && message.length <= 500
    && !/[<>\u0000-\u001f\u007f]/u.test(message) ? message : unavailable;
}

export function createDaybookRequest(dependencies: RequestDependencies = {}) {
  const fetchRequest = dependencies.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs = dependencies.timeoutMs ?? DAYBOOK_REQUEST_TIMEOUT_MS;
  const schedule = dependencies.schedule ?? ((callback, milliseconds) => {
    const timer = setTimeout(callback, milliseconds);
    return () => clearTimeout(timer);
  });

  return async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
    const cancelled = () => new DOMException('The request was cancelled.', 'AbortError');
    if (init.signal?.aborted) throw cancelled();

    const controller = new AbortController();
    let rejectCancellation!: (reason: Error) => void;
    const cancellation = new Promise<never>((_, reject) => { rejectCancellation = reject; });
    const cancel = (reason: Error) => {
      if (controller.signal.aborted) return;
      // Settle independently of fetch/json: a stalled response body may ignore the signal.
      rejectCancellation(reason);
      controller.abort(reason);
    };
    const onAbort = () => cancel(cancelled());
    init.signal?.addEventListener('abort', onAbort, { once: true });
    const clearTimer = schedule(() => cancel(new RequestError(timedOut, 0)), timeoutMs);

    const operation = (async () => {
      try {
        const headers = new Headers(init.headers);
        if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
        const response = await fetchRequest(url, { ...init, signal: controller.signal, cache: 'no-store', headers });
        // Do not start consuming a late response after cancellation has already won.
        if (controller.signal.aborted) throw controller.signal.reason;
        let body: unknown;
        try { body = await response.json(); }
        catch {
          if (controller.signal.aborted) throw controller.signal.reason;
          throw new RequestError(unavailable, response.ok ? 0 : response.status);
        }
        if (controller.signal.aborted) throw controller.signal.reason;
        if (!response.ok) throw new RequestError(responseError(body), response.status);
        return body as T;
      } catch (error) {
        if (controller.signal.aborted) throw controller.signal.reason;
        if (error instanceof RequestError) throw error;
        // Browser/network exceptions can include request URLs or private diagnostics.
        throw new RequestError(unavailable, 0);
      }
    })();

    try { return await Promise.race([operation, cancellation]); }
    finally {
      clearTimer();
      init.signal?.removeEventListener('abort', onAbort);
    }
  };
}

export const request = createDaybookRequest();
