const {test} = require('node:test');
const assert = require('node:assert/strict');
const {mkdtemp, mkdir, writeFile, readFile, cp, rm, readdir} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const path = require('node:path');

test('desktop artifact policy rejects repository build roots but retains dependency dist and compiled server files', async () => {
  const {isDesktopBackendDevelopmentArtifact: backend, isDesktopPackageDevelopmentArtifact: packaged} = await import('../scripts/desktop/artifact-policy.mjs');
  for (const file of ['dist/ash-desktop/ASH-Setup-0.1.3.exe', 'dist/ash-desktop/win-unpacked/ASH.exe',
    'desktop/.stage/backend/server.js', 'desktop/node_modules/electron/dist/electron.exe',
    'test-results/report.zip', 'playwright-report/index.html', 'coverage/index.html', '.next/server/app/page.js']) {
    assert.equal(backend(file), true, file);
    assert.equal(packaged(file), true, file);
    assert.equal(packaged('backend/' + file), true, file);
    assert.equal(backend(file.replaceAll('/', '\\')), true, file);
    assert.equal(packaged(('backend/' + file).replaceAll('/', '\\')), true, file);
  }
  for (const file of ['node_modules/next/dist/server/next-server.js', 'node_modules/@libsql/client/lib-esm/node.js',
    'node_modules/example/node_modules/dependency/dist/index.js', '.next-desktop/server/app/page.js',
    '.next-desktop/static/chunks/main.js', 'public/icon.png', 'server.js', 'package.json']) {
    assert.equal(backend(file), false, file);
    assert.equal(packaged(file), false, file);
    assert.equal(packaged('backend/' + file), false, file);
  }
  assert.equal(packaged('runtime/node.exe'), false);
  assert.equal(packaged('app.asar'), false);
  assert.equal(packaged('BACKEND/DIST/old-release.exe'), true);
});

test('a filtered standalone copy excludes nested release executables while preserving dependency runtime bytes', async () => {
  const {isDesktopBackendDevelopmentArtifact: excluded} = await import('../scripts/desktop/artifact-policy.mjs');
  const root = await mkdtemp(path.join(tmpdir(), 'ash-desktop-artifact-policy-'));
  const source = path.join(root, 'standalone'), target = path.join(root, 'backend');
  const fixtures = new Map([
    ['dist/ash-desktop/ASH-Setup-0.1.3.exe', 'synthetic installer'],
    ['dist/ash-desktop/win-unpacked/ASH.exe', 'synthetic old executable'],
    ['desktop/.stage/backend/dist/ash-desktop/ASH-Setup.exe', 'synthetic recursive output'],
    ['test-results/playtest.zip', 'synthetic report'],
    ['node_modules/next/dist/server/next-server.js', 'required next server runtime'],
    ['node_modules/example/dist/index.js', 'required dependency runtime'],
    ['.next-desktop/server/instrumentation.js', 'required compiled worker'],
    ['server.js', 'required standalone entry'],
  ]);
  try {
    for (const [relative, content] of fixtures) {
      const file = path.join(source, relative); await mkdir(path.dirname(file), {recursive: true}); await writeFile(file, content);
    }
    await cp(source, target, {recursive: true, filter: file => !excluded(path.relative(source, file))});
    for (const [relative, content] of fixtures) {
      if (excluded(relative)) await assert.rejects(readFile(path.join(target, relative)), {code: 'ENOENT'});
      else assert.equal(await readFile(path.join(target, relative), 'utf8'), content);
    }
    assert.deepEqual((await readdir(target)).sort(), ['.next-desktop', 'node_modules', 'server.js']);
  } finally {
    assert.ok(path.resolve(root).startsWith(path.resolve(tmpdir()) + path.sep));
    await rm(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
  }
});
