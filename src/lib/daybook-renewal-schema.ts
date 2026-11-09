import { z } from 'zod';

export const CONNECTION_RENEWAL_LIFETIME_MS = 30 * 24 * 60 * 60_000;

export const renewalRequestSchema = z.object({ requestId: z.uuid() }).strict();
export const renewalReceiptSchema = z.object({
  requestId: z.uuid(),
  deviceId: z.uuid(),
  scope: z.enum(['snapshot:read', 'projects_tasks:write']),
  expiresAt: z.iso.datetime({ offset: true }),
  renewedAt: z.iso.datetime({ offset: true }),
}).strict();
export type RenewalReceipt = z.infer<typeof renewalReceiptSchema>;
