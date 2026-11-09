/** Desktop is an explicit local deployment, never a relaxation of hosted production. */
const hostedMarkers = ['VERCEL', 'NETLIFY', 'CF_PAGES', 'AWS_LAMBDA_FUNCTION_NAME', 'FUNCTIONS_WORKER_RUNTIME',
  'K_SERVICE', 'RENDER', 'RAILWAY_ENVIRONMENT_ID', 'FLY_APP_NAME', 'DYNO'] as const;

export function desktopRuntimeRequested(env: NodeJS.ProcessEnv = process.env) {
  return env.ASH_DESKTOP_RUNTIME !== undefined;
}

function absoluteLocalDatabase(value: string | undefined) {
  if (!value?.startsWith('file:')) return false;
  const filename = value.slice(5);
  if (!filename || /[\0\r\n?#]/.test(filename) || /^[\\/]{2}/.test(filename)) return false;
  // Accept a drive-absolute Windows path or an absolute POSIX path, never a UNC share or URI authority.
  return /^[A-Za-z]:[\\/]/.test(filename) || /^\/(?![\\/])/.test(filename);
}

export function isDesktopRuntime(env: NodeJS.ProcessEnv = process.env) {
  if (env.ASH_DESKTOP_RUNTIME !== '1' || hostedMarkers.some(key => !!env[key]) ||
      !absoluteLocalDatabase(env.DATABASE_URL) || !env.SESSION_SECRET ||
      new TextEncoder().encode(env.SESSION_SECRET).length < 32) return false;
  try {
    const app = new URL(env.APP_URL || '');
    return app.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(app.hostname) &&
      !app.username && !app.password && app.pathname === '/' && !app.search && !app.hash &&
      (env.APP_URL === app.origin || env.APP_URL === app.origin + '/');
  } catch { return false; }
}

/** An invalid explicit request must never fall back to the development allowance. */
export function runtimeModeValid(env: NodeJS.ProcessEnv = process.env) {
  return !desktopRuntimeRequested(env) || isDesktopRuntime(env);
}

export function isLocalAshRuntime(env: NodeJS.ProcessEnv = process.env) {
  if (desktopRuntimeRequested(env)) return isDesktopRuntime(env);
  return env.NODE_ENV !== 'production' && !hostedMarkers.some(key => !!env[key]);
}

/** Callers must reject an invalid explicit desktop mode before using this policy. */
export function requiresHostedSecurity(env: NodeJS.ProcessEnv = process.env) {
  return env.NODE_ENV === 'production' && !isDesktopRuntime(env);
}
