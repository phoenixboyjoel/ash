import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { git, prepareTaskTree } from '../src/lib/ash-task-tree';
import { createClaudeWorker } from '../src/lib/ash-claude';

test('build dispatch edits its own task worktree and refuses dirty or non-repository projects', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ash-build-'));
  const projects = path.join(root,'projects'), scratch = path.join(root,'scratch','ash-worktrees');
  const repo = path.join(projects,'repo'), id = randomUUID();
  try {
    await mkdir(repo,{recursive:true});
    await assert.rejects(prepareTaskTree(repo, id, [projects], undefined, scratch), /Git repository/);
    await git(repo,['init','-b','main']);
    await writeFile(path.join(repo,'sample.txt'),'original');
    await git(repo,['add','sample.txt']);
    await git(repo,['-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','fixture']);
    let launchDir = '';
    const worker = createClaudeWorker({ projectRoots:[projects], taskWorktreeRoot:scratch, env:()=>({ NODE_ENV:'test', ASH_CLAUDE_BINARY: process.execPath,
      ASH_CODEX_BINARY: process.execPath, CLAUDE_CONFIG_DIR: root }), authenticate:()=>({ loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty' }),
      launch: (_binary,args,cwd) => {
        assert.equal(args[0],'sandbox'); assert.ok(args.includes('--include-managed-config'));
        assert.ok(args.includes('--append-system-prompt')); assert.ok(!args.includes('--setting-sources'));
        const tools = args[args.indexOf('--tools')+1].split(',');
        assert.deepEqual(tools,['Read','Edit','Write','Glob','Grep','Bash','Skill']);
        assert.ok(args.find(a => a.includes('.filesystem='))?.includes(JSON.stringify(cwd)+'="write"'));
        launchDir = cwd;
        writeFileSync(path.join(cwd,'sample.txt'),'edited');
        const child = Object.assign(new EventEmitter(), { stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill:()=>true });
        setImmediate(()=>{ child.stdout.write(JSON.stringify({type:'system',subtype:'init',tools})+'\n');
          child.stdout.write(JSON.stringify({type:'result',subtype:'success',result:'Done'})+'\n'); child.emit('close',0); });
        return child as unknown as ChildProcessWithoutNullStreams;
      } });
    const options = { prompt:'Edit sample',workerProfile:'build' as const,buildProject:repo,runId:id };
    const result = await worker.run(options);
    assert.equal(launchDir,path.join(scratch,'repo',id));
    assert.deepEqual(await readdir(projects),['repo']);
    assert.match(result.text,/ash\/task-/); assert.equal((await git(launchDir,['branch','--show-current'])).trim(),'ash/task-'+id);
    assert.equal((await git(repo,['branch','--show-current'])).trim(),'main'); assert.equal(await readFile(path.join(repo,'sample.txt'),'utf8'),'original');
    assert.equal(await readFile(path.join(launchDir,'sample.txt'),'utf8'),'edited');
    await writeFile(path.join(repo,'untracked'),'dirty');
    await assert.rejects(worker.run({...options,runId:randomUUID()}),/clean project tree/);
  } finally { await rm(root,{recursive:true,force:true}); }
});
