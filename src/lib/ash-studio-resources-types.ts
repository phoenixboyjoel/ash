/** Shared display contracts only; no runtime or private configuration imports. */
export interface GameEvidenceSource {
  kind: 'chat' | 'folder' | 'document' | 'release' | 'owner';
  label: string; ref: string; date?: string | null;
}
export interface GameInventoryEntry {
  id: string; title: string; aliases: string[]; hook: string;
  engine: string | null; status: 'concept' | 'prototype' | 'playable' | 'released' | 'unknown';
  ownerStatus: string | null; asOf: string | null; locations: string[];
  reusableAssets: string[]; unknowns: string[]; notes: string; tags: string[];
  sources: GameEvidenceSource[];
}
export interface GameInventoryView {
  schemaVersion: 1; compiledAt: string;
  coverage: { sources: { label: string; count: number; scope: string; limitation?: string }[]; limitations: string[] };
  entries: GameInventoryEntry[];
}
export interface ToolkitEntry {
  id: string; name: string; category: string;
  where: 'pc' | 'mac' | 'subscription' | 'service';
  route: 'direct' | 'codex' | 'claude' | 'not-connected';
  availability: 'verified' | 'configured' | 'research-only' | 'unavailable';
  summary: string; when: string[]; how: string[]; cost: string; limits: string[];
  docs: { label: string; url: string }[]; verifiedAt: string | null;
}
export interface ToolkitView {
  schemaVersion: 1; compiledAt: string;
  policy: { localInferenceOnly: true; apiCreditsAllowed: false; externalSpendAllowed: false };
  entries: ToolkitEntry[];
}
