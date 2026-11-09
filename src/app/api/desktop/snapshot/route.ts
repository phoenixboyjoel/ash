import { apiError } from '@/lib/auth';
import { readDesktopSnapshot, requireDesktopReader } from '@/lib/daybook-desktop';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;
export async function GET(request: Request) {
  try {
    const snapshot = await readDesktopSnapshot(await requireDesktopReader(request));
    // Validate the whole bounded snapshot before returning any bytes. Streaming avoids the
    // hosting platform's smaller buffered-response limit without exposing a partial success.
    let bytes = new TextEncoder().encode(JSON.stringify(snapshot));
    let offset = 0;
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) { bytes = new Uint8Array(); controller.close(); return; }
        const end = Math.min(offset + 64 * 1024, bytes.length);
        controller.enqueue(bytes.subarray(offset, end)); offset = end;
      },
      cancel() { bytes = new Uint8Array(); },
    }), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store, private',
      'X-Content-Type-Options': 'nosniff', 'X-Accel-Buffering': 'no' } });
  }
  catch (error) { return apiError(error); }
}
