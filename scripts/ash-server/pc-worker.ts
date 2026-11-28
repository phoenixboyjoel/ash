import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { createPcWorker } from '../../src/lib/ash-pc-worker';
import { pcTokenPattern } from '../../src/lib/ash-pc-bridge';

const localPath = z.string().min(1).max(1024).refine(filename => path.isAbsolute(filename) &&
  !/onedrive|[\0\r\n]/i.test(filename) && !/^[\\/]{2}/.test(filename));
const configSchema = z.object({ version: z.literal(1), token: z.string().regex(pcTokenPattern),
  receiptDirectory: localPath, environmentModule: localPath, workingDirectory: localPath,
  certificateFile: localPath, privateKeyFile: localPath }).strict();

async function ordinary(filename: string, type: 'file' | 'directory', limit?: number) {
  const info = await lstat(filename);
  const normalize = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
  if ((type === 'file' ? !info.isFile() : !info.isDirectory()) || (limit !== undefined && info.size > limit) ||
    normalize(path.resolve(filename)) !== normalize(await realpath(filename))) throw new Error('Invalid PC worker path');
}

async function main() {
  if (process.platform !== 'win32' || process.argv.length !== 3) throw new Error('This service requires the private Windows worker configuration');
  // A forked worker belongs to its supervisor. The CLI still supports a local
  // standalone diagnostic launch, but must never outlive a lost IPC owner.
  const managed = typeof process.send === 'function';
  let worker: ReturnType<typeof createPcWorker> | undefined;
  let stopping = false;
  const stop = async () => {
    if (stopping) return; stopping = true;
    const deadline = setTimeout(() => process.exit(1), 5000);
    try {
      // First abort jobs, fsync/close receipts and await existing native process
      // cleanup. Only abandon a stranded operation at the explicit deadline.
      await worker?.close(); clearTimeout(deadline); process.exit(0);
    } catch { clearTimeout(deadline); process.exit(1); }
  };
  process.on('SIGINT', () => void stop()); process.on('SIGTERM', () => void stop());
  if (managed) {
    process.on('disconnect', () => void stop());
    process.on('message', value => {
      if (value && typeof value === 'object' && 'type' in value && value.type === 'ash-worker-shutdown') void stop();
    });
    if (!process.connected) { await stop(); return; }
  }

  const filename = localPath.parse(process.argv[2]);
  await ordinary(filename, 'file', 8192);
  const config = configSchema.parse(JSON.parse(await readFile(filename, 'utf8')));
  await ordinary(config.workingDirectory, 'directory');
  await ordinary(config.environmentModule, 'file', 256 * 1024);
  await ordinary(config.certificateFile, 'file', 16_384);
  await ordinary(config.privateKeyFile, 'file', 16_384);
  const [cert, key] = await Promise.all([readFile(config.certificateFile), readFile(config.privateKeyFile)]);
  if (path.extname(config.environmentModule).toLowerCase() !== '.mjs') throw new Error('Invalid environment module');
  // This is the pre-existing private desktop profile, not a new database
  // configuration. Do not import ASH's application, DB, or background workers.
  const existing: { personalEnv?: unknown } = await import(pathToFileURL(config.environmentModule).href);
  const personal = z.record(z.string().regex(/^[^=\0]+$/), z.string().refine(value => !value.includes('\0'))).parse(existing.personalEnv);
  for (const key of Object.keys(process.env)) if (/^(?:ASH_|DATABASE_|DAYBOOK_|TURSO_)/i.test(key)) delete process.env[key];
  Object.assign(process.env, personal);
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE', 'NODE_TLS_REJECT_UNAUTHORIZED',
    'ASH_PC_WORKER_TOKEN', 'ASH_PC_WORKER_URL', 'ASH_PC_WORKER_CERTIFICATE', 'ASH_DESKTOP_ACCESS_TOKEN', 'ASH_DESKTOP_LAUNCH_TOKEN']) delete process.env[key];
  Object.assign(process.env, { ASH_WORKSPACE_ROOT: config.workingDirectory, ASH_DESKTOP_RUNTIME: '1',
    NODE_ENV: 'production', APP_URL: 'http://127.0.0.1:3048' });
  const { isDesktopRuntime } = await import('../../src/lib/runtime-mode');
  if (!isDesktopRuntime()) throw new Error('Invalid registered local ASH environment');
  if (stopping) return;
  worker = createPcWorker({ token: config.token, receiptDirectory: config.receiptDirectory, tls: { cert, key } });
  await worker.listen(3049);
}

// Avoid logging config values, credentials or imported environment errors.
void main().catch(() => { console.error('ASH PC worker startup failed. Check its private configuration and local port.'); process.exit(1); });
