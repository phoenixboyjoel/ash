import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { canonicalProject, git, prepareTaskTree, projectRoots, taskDirectory, taskSandboxArgs, taskWorktreeRoot, type TaskTree } from './ash-task-tree';
import { AshRuntimeError, type AshTurnOptions, type AshTurnResult } from './ash-codex';
import type { ReviewEvidence } from './ash-review';

type TestResult = { testsPassed: boolean | null; testOutput: string };
const exec = promisify(execFile);
export function projectTestCommand(guide: string): string[] | null {
  const commands = guide.replace(/((?:test(?:s| command)?|run tests)\s*:\s*)`([^`\r\n]+)`/gi, '$1$2').split(/[\n;`]/).map(part => part.trim().replace(/^[*-]\s+/, '').replace(/[.]$/, ''));
  // Prefer a named command. Support prose such as "Verify: npm run check; npm test; npm run build."
  const named = commands.map(c => c.match(/^(?:test(?:s| command)?|run tests)\s*:\s*(.+)$/i)?.[1]).find(Boolean);
  const candidate = named ?? commands.map(c => c.replace(/^(?:run|verify)\s*:\s*/i, '')).find(c =>
    /^(?:(?:npm|pnpm|yarn) (?:run )?test\b|node --test\b|cargo test\b|go test\b|dotnet test\b|pytest\b|python -m (?:pytest|unittest)\b)/i.test(c));
  if (!candidate) {
    if (/^\s*(?:tests?|test command|verify)\s*:/im.test(guide)) throw Error('Unsupported declared test command.');
    return null;
  }
  // Arguments go to the executable verbatim. Refuse shell pipelines, expansion and redirection.
  const words = candidate.split(/\s+/);
  if (!words.every(w => /^[A-Za-z0-9_./:@=*-]+$/.test(w))) throw Error('Unsupported test command syntax.');
  return words;
}

const testExitMarker = 'ASH_PROJECT_TEST_EXIT=';
// Only this parent-owned launcher emits the final status marker, after the test process exits.
const testLauncher = `const {spawn}=require('node:child_process');
const args=process.argv.slice(1);
const win=process.platform==='win32' && /^(npm|pnpm|yarn)(?:\\.cmd)?$/i.test(args[0]);
const child=spawn(win?process.env.ComSpec:args[0],win?['/d','/c',...args]:args.slice(1),{stdio:'inherit',windowsHide:true});
child.on('error',()=>process.exitCode=125);
child.on('close',code=>{if(Number.isInteger(code)&&code>=0&&!process.exitCode)console.log('\\nASH_PROJECT_TEST_EXIT='+code);});`;
type TestExecutor = (sandbox: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<{stdout:string;stderr:string}>;
const sandboxTest: TestExecutor = (sandbox,args,cwd,env,signal) => exec(sandbox,args,{cwd,env,signal,timeout:15*60_000,maxBuffer:8*1024*1024,windowsHide:true});
export async function projectTests(tree: TaskTree, signal?: AbortSignal, execute: TestExecutor = sandboxTest, sandbox = process.env.ASH_CODEX_BINARY): Promise<TestResult> {
  const files = await git(tree.cwd,['ls-tree','--name-only',tree.base,'--','AGENTS.md'],signal);
  const guide = files.trim() ? await git(tree.cwd,['show',tree.base + ':AGENTS.md'],signal) : '';
  const command = projectTestCommand(guide);
  if (!command) return { testsPassed:null,testOutput:'No project test command found in the branch-point AGENTS.md.' };
  if (!sandbox || !path.isAbsolute(sandbox)) throw Error('Test sandbox unavailable.');
  const env: NodeJS.ProcessEnv = { NODE_ENV:'test', Path:process.env.Path ?? process.env.PATH, SystemRoot:process.env.SystemRoot,
    ComSpec:process.env.ComSpec, TEMP:process.env.TEMP, TMP:process.env.TMP, USERPROFILE:process.env.USERPROFILE,
    APPDATA:process.env.APPDATA, LOCALAPPDATA:process.env.LOCALAPPDATA };
  const paths = [...(env.Path ?? '').split(path.delimiter), path.dirname(process.execPath)];
  const args = taskSandboxArgs(tree.cwd, paths, false, [process.execPath, '-e', testLauncher, '--', ...command]);
  const temp = await mkdtemp(path.join(tree.cwd,'.ash-test-tmp-'));
  let stdout: string, stderr: string;
  try {
    env.TEMP = env.TMP = env.TMPDIR = temp;
    ({stdout,stderr} = await execute(sandbox,args,tree.cwd,env,signal));
  } finally { await rm(temp,{recursive:true,force:true,maxRetries:5,retryDelay:100}); }
  const match = stdout.trimEnd().match(/\nASH_PROJECT_TEST_EXIT=(\d+)$/);
  if (!match) throw Error('Test exit unconfirmed.');
  const output = stdout.slice(0,stdout.lastIndexOf(testExitMarker))+stderr;
  return { testsPassed:Number(match[1]) === 0, testOutput:command.join(' ')+'\n'+
    (output.length>6000 ? '[Earlier output shortened]\n'+output.slice(-6000) : output) };
}

export async function collectEvidence(tree: TaskTree, signal?: AbortSignal, runTests = projectTests): Promise<ReviewEvidence> {
  const incomplete = (message:string):ReviewEvidence => ({base:tree.base,disposition:'incomplete',testsPassed:null,testOutput:message,diff:''});
  try {
    if ((await git(tree.cwd,['branch','--show-current'],signal)).trim() !== tree.branch) return incomplete('Task branch changed.');
    const names = async () => {
      const tracked = await git(tree.cwd,['diff','--no-renames','--name-only','-z',tree.base,'--'],signal);
      const untracked = await git(tree.cwd,['ls-files','--others','--exclude-standard','-z'],signal);
      return { files:(tracked+untracked).split('\0').filter(Boolean), untracked:untracked.split('\0').filter(Boolean) };
    };
    if (!(await names()).files.length) return {base:tree.base,disposition:'unchanged',testsPassed:null,testOutput:'No changed files.',diff:''};
    const tests = await runTests(tree,signal);
    const { files, untracked } = await names();
    if (files.some(f => /(^|\/)(\.env(?:\.|$)|\.ssh\/|credentials\.json$)|\.(?:pem|key|pfx|db|sqlite)$/i.test(f)))
      return {...incomplete('Private file changes require owner inspection.'),testsPassed:tests.testsPassed};
    if (tests.testsPassed === false) return {base:tree.base,disposition:'changed',...tests,diff:''};
    if (files.every(f => /\.(md|rst)$/i.test(f) || /^(?:docs\/.*|README|LICENSE|CHANGELOG)\.txt$/i.test(f))) return {base:tree.base,disposition:'docs',...tests,diff:''};
    let diff = await git(tree.cwd,['diff','--no-ext-diff','--no-textconv','--no-renames',tree.base,'--'],signal);
    for (const file of untracked) {
      if (diff.length > 25000) break;
      try { await git(tree.cwd,['diff','--no-index','--no-ext-diff','--no-textconv','--','/dev/null',file],signal); }
      catch (error) { const e=error as {code?:unknown; stdout?:string}; if(e.code!==1 || !e.stdout)throw error; diff+=e.stdout; }
    }
    if (!diff.trim() || diff.length > 25000 || /^(Binary files |Submodule |[-+]Subproject commit )/m.test(diff))
      return {...incomplete('The complete text diff is unavailable or exceeds the review limit.'),testsPassed:tests.testsPassed};
    return {base:tree.base,disposition:'changed',...tests,diff};
  } catch { signal?.throwIfAborted(); return incomplete('Could not verify the branch, diff or declared test command.'); }
}

export async function runProjectWorker(options: AshTurnOptions, run:(options:AshTurnOptions)=>Promise<AshTurnResult>, roots=projectRoots, tests=projectTests, scratch=taskWorktreeRoot): Promise<AshTurnResult> {
  if (!options.collectChanges) return run(options);
  const id = options.resumeTask?.id ?? options.runId!;
  let tree: TaskTree;
  if (options.resumeTask) {
    const project = await canonicalProject(options.buildProject,id,roots);
    if (!/^[0-9a-f]{40,64}$/.test(options.resumeTask.base))
      throw new AshRuntimeError('invalid_input','The original task worktree is unavailable.');
    const expected = taskDirectory(project,id,scratch);
    const cwd = await realpath(expected);
    const commonDir = (dir:string) => git(dir,['rev-parse','--path-format=absolute','--git-common-dir'],options.signal);
    if (path.relative(expected,cwd) ||
      (await commonDir(project)).trim() !== (await commonDir(cwd)).trim() ||
      (await git(cwd,['branch','--show-current'],options.signal)).trim() !== 'ash/task-'+id)
      throw new AshRuntimeError('invalid_input','The original task worktree identity changed.');
    tree={cwd,base:options.resumeTask.base,branch:'ash/task-'+id};
  } else tree=await prepareTaskTree(options.buildProject,id,roots,options.signal,scratch);
  await options.onBeforeAction?.(); options.signal?.throwIfAborted();
  const result=await run({...options,taskTree:tree}).catch(error=>{
    if (error instanceof AshRuntimeError && error.code==='usage_limit')
      error.usageContext={actionsStarted:error.usageContext?.actionsStarted ?? false,base:tree.base};
    throw error;
  });
  if(result.status!=='completed')return result;
  await options.onBeforeAction?.(); options.signal?.throwIfAborted();
  return {...result,evidence:await collectEvidence(tree,options.signal,tests),text:result.text.includes(tree.cwd)?result.text:result.text+'\nWorktree: '+tree.cwd+'\nBranch: '+tree.branch};
}
