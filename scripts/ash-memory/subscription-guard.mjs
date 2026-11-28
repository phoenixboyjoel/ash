import { spawnSync } from 'node:child_process';
import path from 'node:path';

export function subscriptionDecision(environment, authentication) {
  // API credentials, cloud providers and custom gateways cannot silently win
  // precedence over Joel's subscription. Never echo credential values.
  const forbidden = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_API_KEY', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_CUSTOM_HEADERS'];
  if (forbidden.some(key => environment[key] && environment[key] !== '0')) return 'paid_route_configured';
  if (authentication?.loggedIn !== true || authentication.authMethod !== 'claude.ai'
    || authentication.apiProvider !== 'firstParty') return 'subscription_unverified';
  return 'allowed';
}

/**
 * @param {NodeJS.ProcessEnv} environment
 * @param {(binary: string, args: string[], options: import('node:child_process').SpawnSyncOptionsWithStringEncoding) => {status: number | null, stdout: string}} run
 */
export function verifyClaudeSubscription(environment = process.env, run = spawnSync) {
  const binary = path.join(environment.APPDATA ?? '', 'npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe');
  // `auth status` reads authentication metadata; it starts no model turn.
  const child = run(binary, ['auth', 'status', '--json'], {
    env: environment, windowsHide: true, encoding: 'utf8', timeout: 6000, maxBuffer: 32768,
  });
  let authentication;
  try { authentication = JSON.parse(child.stdout); } catch { /* refuse unknown auth */ }
  return subscriptionDecision(environment, child.status === 0 ? authentication : undefined);
}

// This module's former global UserPromptSubmit command is retired. A separate
// CLI account probe cannot establish the billing/authentication of the native
// application's current session. Existing sessions may cache the old hook, so
// direct execution deliberately performs no probe and exits successfully.
// ASH's managed worker still calls subscriptionDecision after native auth
// verification, with API credentials stripped and no paid-provider fallback.
