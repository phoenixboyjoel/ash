/** Root-relative build artifacts are never runtime dependencies. Dependency dist folders remain allowed. */
const generatedRoots = new Set(['dist', 'desktop', 'test-results', 'playwright-report', 'coverage', '.next']);

export function isDesktopBackendDevelopmentArtifact(relative) {
  const parts = relative.replaceAll('\\', '/').split('/').filter(part => part && part !== '.');
  return generatedRoots.has(parts[0]?.toLowerCase());
}

/** Used for both a backend parity walk and the final resources/ walk. */
export function isDesktopPackageDevelopmentArtifact(relative) {
  const normalized = relative.replaceAll('\\', '/');
  return isDesktopBackendDevelopmentArtifact(normalized.toLowerCase().startsWith('backend/') ? normalized.slice('backend/'.length) : normalized);
}
