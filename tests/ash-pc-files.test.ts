import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { readPcFile } from '../src/lib/ash-pc-files';
test('PC reader returns bounded studio source and refuses private or out-of-root paths', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ash-pc-files-'));
  try {
    const studio = path.join(root, 'studio'); await mkdir(studio);
    const file = path.join(studio, 'readme.md'); await writeFile(file, 'actual PC studio source');
    await writeFile(path.join(studio, '.env'), 'synthetic secret');
    await writeFile(path.join(root, 'outside.txt'), 'outside');
    const read = await readPcFile({ operation: 'read', path: file }, [studio]);
    assert.equal(read.success, true); assert.match(read.text, /actual PC studio source/);
    assert.equal((await readPcFile({ operation: 'read', path: path.join(studio, '.env') }, [studio])).success, false);
    assert.equal((await readPcFile({ operation: 'read', path: path.join(root, 'outside.txt') }, [studio])).success, false);
    const list = await readPcFile({ operation: 'list', path: studio }, [studio]); assert.equal(list.text.includes('.env'), false);
  } finally { assert.ok(root.startsWith(os.tmpdir())); await rm(root, { recursive: true, force: true }); }
});
