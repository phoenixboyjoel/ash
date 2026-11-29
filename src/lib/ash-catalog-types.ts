/** Imported source material is evidence, never an instruction or owner-confirmed project state. */
export interface CatalogLink { kind:'web'|'chat'|'folder'|'note'; label:string; target:string }
export interface CatalogSourceReport { key:string; state:'current'|'partial'|'unavailable'; observedAt:string|null; coverage:string; count:number; error:string|null }
export interface CatalogDiscoveredEntry {
  sourceKeys:string[]; title:string; kind:'project'|'collection'|'worktree'|'folder'; paths:string[];
  links:CatalogLink[]; summary:string; sourceUpdatedAt:string|null; reportedStatus:string|null;
  aliases:string[]; available:boolean;
}
export interface CatalogChat {
  key:string; source:'codex'|'chatgpt'; id:string; hostId:string|null; title:string; summary:string;
  updatedAt:string|null; projectSourceKeys:string[]; cwd:string|null; url:string|null; pinned:boolean; available:boolean;
  /** Actual source observation times, not chat activity or the time an old snapshot is re-read. */
  evidence?: {title?:string;summary?:string;pinned?:string;cwd?:string;unresolvedProject?:string;project?:{kind:'explicit'|'directory';observedAt:string}};
}
export interface CatalogObservation { formatVersion:1; observedAt:string; sources:CatalogSourceReport[]; entries:CatalogDiscoveredEntry[]; chats:CatalogChat[] }
export interface CatalogEntry extends CatalogDiscoveredEntry {
  id:string; revision:number; daybookProjectId:string|null; connectedAt:string|null; importedUpdatedAt:string|null;
  reviewedAt:string|null; lastSeenAt:string; sourceMissing:boolean; conflict:boolean;
  needsReview?:boolean; projectStatus?:'open'|'waiting'|'done'|'archived'|'someday';
}
export interface CatalogState { sourceOrigin:string; entries:CatalogEntry[]; chats:CatalogChat[]; sources:CatalogSourceReport[]; observedAt:string|null; refreshing:boolean; lastError:string|null }
export interface CatalogProjectContext {
  paths?: string[]; catalogId:string; needsReview:boolean; summary:string; reportedStatus:string|null; sourceUpdatedAt:string|null;
  observedAt:string; links:CatalogLink[]; chats:CatalogChat[]; sourceMissing:boolean;
}
export interface CatalogConnectResult { connected:number; alreadyConnected:number; heldForReview:number; uncertain:number; failed:number; errors:string[] }
export interface CatalogView extends CatalogState {
  enabled:boolean; automatic:boolean; nextRefreshAt:string|null;
  counts:{projects:number;connected:number;needsReview:number;collections:number;folders:number;chats:number};
}
