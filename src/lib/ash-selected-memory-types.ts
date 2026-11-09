/** Exact browser-safe pointer. Record contents are resolved by the authenticated server. */
export interface AshMacReference {
  sourceOrigin: string;
  installationId: string;
  id: string;
  revision: number;
}
