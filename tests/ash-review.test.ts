import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { projectTests, runProjectWorker } from '../src/lib/ash-project-review';
import { reviewProjectTurn } from '../src/lib/ash-review';
import { git } from '../src/lib/ash-task-tree';
import type { AshTurnOptions } from '../src/lib/ash-codex';
const exec = promisify(execFile);

for (const scenario of ['planted bug','test failure','docs only','no changes','invalid review','looks good','rebuttal'] as const)
  test('independent review workflow: '+scenario, async () => {
    const root=await mkdtemp(path.join(tmpdir(),'ash-review-')), repo=path.join(root,'project');
    try {
      await mkdir(repo); await git(repo,['init','-b','main']);
      await writeFile(path.join(repo,'AGENTS.md'),'Test: node --test');
      await writeFile(path.join(repo,'test.cjs'),"const test=require('node:test');test('positive',()=>{if(require('./math.cjs')(2)!==4)throw Error('wrong positive result')});");
      await writeFile(path.join(repo,'math.cjs'),'module.exports = x => x * 2;\n');
      await git(repo,['add','.']); await git(repo,['-c','user.name=Test','-c','user.email=fixture@example.invalid','commit','-m','base']);
      const options:AshTurnOptions={prompt:'Private prior conversation',runId:randomUUID(),collectChanges:true,buildProject:repo,workerProfile:'build'};
      let authors=0, reviewers=0, testRuns=0, tree='';
      const reviewed = await reviewProjectTurn('claude',options,'Support negative inputs', async (who,child) => {
        if(who==='codex'){
          reviewers++;assert.equal(child.workerProfile,'review');assert.equal(child.tools,undefined);
          const input=JSON.parse(child.prompt);
          assert.deepEqual(Object.keys(input),['originalRequest','diff','testOutput']);assert.equal(input.originalRequest,'Support negative inputs');
          assert.match(input.testOutput,/positive/);assert.doesNotMatch(child.prompt,/Private prior conversation|secret author narrative/);
          if(scenario==='invalid review')return {status:'completed',text:'I checked it.'};
          if(scenario==='looks good')return {status:'completed',text:'Looks good.'};
          assert.match(input.diff,/Math\.abs/);assert.match(input.diff,/new-file\.js/);
          return {status:'completed',text:JSON.stringify({findings:[{file:'math.cjs',line:1,severity:'high',description:'Math.abs loses the sign for negative inputs.'}]})};
        }
        return runProjectWorker(child, async scoped => {
          tree=scoped.taskTree!.cwd; authors++;
          if(authors===2) {
            assert.ok(scoped.resumeTask);assert.equal(scoped.resumeTask.id,options.runId);
            if(scenario!=='rebuttal')await writeFile(path.join(tree,'math.cjs'),'module.exports = x => 2 * x;\n');
            return {status:'completed',text:scenario==='rebuttal'?'Disputed sign requirement.':'Corrected sign handling.'};
          }
          if(scenario==='docs only')await writeFile(path.join(tree,'README.md'),'docs\n');
          else if(scenario!=='no changes'){
            await writeFile(path.join(tree,'math.cjs'),scenario==='test failure'?'module.exports = x => 0;\n':'module.exports = x => Math.abs(x) * 2;\n');
            await writeFile(path.join(tree,'new-file.js'),'// new file\n');
          }
          return {status:'completed',text:'secret author narrative'};
        },[root],async task=>{
          testRuns++;
          return projectTests(task,undefined,async (_sandbox,args,cwd,env)=>{
            const [binary,...command]=args.slice(args.indexOf('--')+1);
            assert.equal(binary,process.execPath);assert.ok(args.some(a=>a.endsWith('.network.enabled=false')));
            return exec(binary,command,{cwd,env});
          },process.execPath);
        },path.join(root,'scratch','ash-worktrees'));
      });
      const second=['planted bug','test failure','rebuttal'].includes(scenario);
      assert.equal(authors,second?2:1,reviewed.text);
      assert.equal(reviewers,['no changes','docs only','test failure'].includes(scenario)?0:1);
      assert.equal(testRuns,scenario==='no changes'?0:authors);
      assert.equal((await git(repo,['status','--porcelain'])).trim(),'');
      if(scenario==='planted bug'){assert.match(reviewed.text,/math.cjs:1 \[high\]/);assert.match(reviewed.text,/Follow-up tests passed/);
        assert.equal((await exec(process.execPath,['-p',"require('./math.cjs')(-2)"],{cwd:tree})).stdout.trim(),'-4');}
      if(scenario==='test failure')assert.match(reviewed.text,/Tests failed[\s\S]+Corrected sign/);
      if(scenario==='docs only')assert.match(reviewed.text,/Only documentation/);
      if(scenario==='invalid review')assert.match(reviewed.text,/Review incomplete/);
      if(scenario==='looks good')assert.match(reviewed.text,/No findings/);
      if(scenario==='rebuttal')assert.match(reviewed.text,/Disputed sign requirement/);
      assert.equal(await readFile(path.join(repo,'math.cjs'),'utf8'),'module.exports = x => x * 2;\n');
    } finally {await rm(root,{recursive:true,force:true});}
  });
test('project test declarations keep arguments and refuse unsupported shell syntax', async () => {
  const { projectTestCommand } = await import('../src/lib/ash-project-review');
  assert.deepEqual(projectTestCommand('Run: npm run dev. Verify: npm run check; npm test; npm run build.'),['npm','test']);
  assert.deepEqual(projectTestCommand('Test command: python -m unittest discover -s tests'),['python','-m','unittest','discover','-s','tests']);
  assert.throws(()=>projectTestCommand('Test: npm test && npm run publish'),/Unsupported/);
  assert.equal(projectTestCommand('No verification is documented.'),null);
});
