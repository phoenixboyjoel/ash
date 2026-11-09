import { apiError, json, requireOwner } from '@/lib/auth';
import { ensureMessagingTables } from '@/lib/messaging';
import { execute } from '@/lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request);
    await ensureMessagingTables();
    const result = await execute("SELECT local_day, status, error_code, updated_at FROM sms_deliveries WHERE owner_id = ? AND delivery_key NOT LIKE 'test:%' ORDER BY created_at DESC, delivery_key DESC LIMIT 20", [owner]);
    return json({ deliveries: result.rows.map(row => ({
      localDay: String(row.local_day), status: String(row.status),
      errorCode: row.error_code === null ? null : String(row.error_code), updatedAt: String(row.updated_at),
    })) });
  } catch (error) { return apiError(error); }
}
