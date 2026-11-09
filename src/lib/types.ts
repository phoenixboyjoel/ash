export type ItemKind = 'task' | 'appointment' | 'note' | 'person' | 'deal' | 'project';
export type ItemStatus = 'open' | 'waiting' | 'done' | 'archived' | 'someday';
export interface OrganizerItem {
  id: string; kind: ItemKind; title: string; body: string; rawText: string;
  status: ItemStatus; priority: number; dueDate: string | null;
  scheduledAt: string | null; deferUntil: string | null; timezone: string;
  contactId: string | null; projectId: string | null; nextAction: string;
  stage: string; email: string; phone: string; company: string;
  value: number | null; currency: string; businessHours: string;
  source: string; createdAt: string; updatedAt: string; reviewedAt?: string | null;
}
export type ItemInput = Partial<Omit<OrganizerItem, 'id' | 'createdAt' | 'updatedAt' | 'reviewedAt'>> & {kind: ItemKind; title: string};
export interface OrganizerSettings {
  displayName: string; timezone: string; digestTime: string;
  digestEnabled: boolean; phone: string; smsConsent: boolean;
}
export interface IntegrationStatus {
  ai: boolean; sms: boolean; smsVerified?: boolean; cloud: boolean; scheduler: boolean;
}
export interface SMSConnection {
  configured: boolean; assistantNumber: string | null; phone: string; consent: boolean;
  phoneVerified: boolean; verifiedAt: string | null; lastReceivedAt: string | null;
  pairingExpiresAt: string | null;
  testDelivery: {status:string;errorCode:string|null;updatedAt:string} | null;
  schedulerEnabled: boolean; digestEnabled: boolean; digestTime: string; timezone: string;
}
export interface CaptureSuggestion {
  kind: ItemKind; title: string; body: string; dueDate: string | null;
  scheduledAt: string | null; clarification: string | null;
  mode: 'ai' | 'basic';
}
