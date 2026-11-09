import {randomUUID} from 'node:crypto';
import {mkdir, open, readFile, rename, stat, unlink} from 'node:fs/promises';
import path from 'node:path';
import {z} from 'zod';

export const MAX_DESKTOP_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const DESTINATION = path.resolve(__dirname, '../../data/ash-demo/catalog-tool-observation.json');
const text = (max:number) => z.string().max(max).refine(value => !value.includes('\0'));
const projectId = text(200).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const timestamp = z.union([text(100),z.number().finite(),z.null()]).optional();
const projectSchema = z.object({
  projectId,projectKind:z.enum(['local','chatgpt','remote']),label:text(1000).min(1),
  path:text(4096).nullable().optional(),hostId:text(300).nullable().optional(),isGitRepository:z.boolean().optional(),
});
const threadSchema = z.object({
  id:z.uuid(),kind:z.enum(['codex','chatgpt']),projectId:projectId.nullable().optional(),hostId:text(300).nullable().optional(),
  title:text(10_000),titleTruncated:z.boolean().optional(),summary:text(20_000).nullable().optional(),
  cwd:text(4096).nullable().optional(),updatedAt:timestamp,
});
const snapshotSchema = z.object({
  observedAt:text(100),
  projects:z.object({schemaVersion:z.literal(2),projects:z.array(projectSchema).max(2000)}),
  threads:z.object({schemaVersion:z.literal(4),threads:z.array(threadSchema).max(50),pinnedThreads:z.array(threadSchema).max(500),
    unavailableHosts:z.array(z.unknown()).max(100).optional(),unavailableSources:z.array(z.unknown()).max(100).optional()}),
}).strict();

export class DesktopSnapshotError extends Error {
  constructor(message = 'The desktop catalog could not be saved. The previous snapshot was retained.') {super(message);this.name='DesktopSnapshotError';}
}

export function parseDesktopSnapshot(raw:string, now=Date.now()) {
  if (Buffer.byteLength(raw,'utf8') > MAX_DESKTOP_SNAPSHOT_BYTES) throw new DesktopSnapshotError('Desktop catalog input exceeded the 2 MiB limit. The previous snapshot was retained.');
  let input:z.infer<typeof snapshotSchema>;
  try {input=snapshotSchema.parse(JSON.parse(raw));} catch {throw new DesktopSnapshotError('Desktop catalog input did not match the supported tool format. The previous snapshot was retained.');}
  const observed = Date.parse(input.observedAt);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(input.observedAt) || !Number.isFinite(observed)
    || observed < now - 24*60*60_000 || observed > now + 60_000) throw new DesktopSnapshotError('The desktop observation timestamp was stale or invalid. The previous snapshot was retained.');
  const identities = input.projects.projects.map(project => `${project.projectKind}:${project.projectId}`);
  if(new Set(identities).size !== identities.length) throw new DesktopSnapshotError('The desktop project list contained duplicate identities. The previous snapshot was retained.');
  for(const list of [input.threads.threads,input.threads.pinnedThreads]) {
    const ids=list.map(thread=>`${thread.kind}:${thread.hostId??''}:${thread.id}`);
    if(new Set(ids).size!==ids.length) throw new DesktopSnapshotError('A desktop chat list contained duplicate identities. The previous snapshot was retained.');
  }
  // Availability is retained without copying connector diagnostics, settings, or unrelated tool fields.
  return {...input,observedAt:new Date(observed).toISOString(),threads:{...input.threads,
    unavailableHosts:(input.threads.unavailableHosts??[]).map(()=>({unavailable:true})),
    unavailableSources:(input.threads.unavailableSources??[]).map(()=>({unavailable:true}))}};
}

interface PublishOptions {destination?:string;now?:number;replace?:typeof rename}
/** The CLI always writes the fixed catalog file. Destination/replace injection is solely for isolated tests. */
export async function publishDesktopSnapshot(raw:string, options:PublishOptions={}) {
  const snapshot=parseDesktopSnapshot(raw,options.now),serialized=JSON.stringify(snapshot,null,2)+'\n';
  if(Buffer.byteLength(serialized,'utf8')>MAX_DESKTOP_SNAPSHOT_BYTES)throw new DesktopSnapshotError('The formatted desktop catalog exceeded the 2 MiB limit. The previous snapshot was retained.');
  const destination=options.destination??DESTINATION,directory=path.dirname(destination),lockPath=destination+'.publish.lock';
  await mkdir(directory,{recursive:true});
  let lock:Awaited<ReturnType<typeof open>>|undefined,temp:string|undefined;
  try {
    try{lock=await open(lockPath,'wx',0o600);}catch{throw new DesktopSnapshotError('Another desktop catalog publication is active or needs cleanup. The previous snapshot was retained.');}
    try {
      const metadata=await stat(destination);
      if(metadata.isFile()&&metadata.size<=MAX_DESKTOP_SNAPSHOT_BYTES){
        const previous=JSON.parse(await readFile(destination,'utf8')) as {observedAt?:unknown};
        if(typeof previous.observedAt==='string'&&Date.parse(previous.observedAt)>Date.parse(snapshot.observedAt))throw new DesktopSnapshotError('A newer desktop observation is already saved. The previous snapshot was retained.');
      }
    } catch(error) {if(error instanceof DesktopSnapshotError)throw error; /* A missing or invalid previous file can be repaired by validated input. */}
    temp=path.join(directory,`.catalog-tool-observation.${randomUUID()}.pending`);
    const output=await open(temp,'wx',0o600);
    try{await output.writeFile(serialized,'utf8');await output.sync();}finally{await output.close();}
    await (options.replace??rename)(temp,destination);temp=undefined;
    return {published:true,projects:snapshot.projects.projects.length,recentChats:snapshot.threads.threads.length,
      pinnedChats:snapshot.threads.pinnedThreads.length,unavailableSources:snapshot.threads.unavailableHosts.length+snapshot.threads.unavailableSources.length};
  }catch(error){if(error instanceof DesktopSnapshotError)throw error;throw new DesktopSnapshotError();}
  finally{if(temp)await unlink(temp).catch(()=>{});if(lock){await lock.close().catch(()=>{});await unlink(lockPath).catch(()=>{});}}
}

async function main() {
  try {
    if(process.argv.length!==2)throw new DesktopSnapshotError('This publisher accepts JSON on standard input only. The previous snapshot was retained.');
    let length=0;const chunks:Buffer[]=[];
    for await (const chunk of process.stdin){const bytes=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);length+=bytes.length;
      if(length>MAX_DESKTOP_SNAPSHOT_BYTES)throw new DesktopSnapshotError('Desktop catalog input exceeded the 2 MiB limit. The previous snapshot was retained.');chunks.push(bytes);}
    process.stdout.write(JSON.stringify(await publishDesktopSnapshot(Buffer.concat(chunks).toString('utf8')))+'\n');
  }catch(error){process.stderr.write((error instanceof DesktopSnapshotError?error.message:'The desktop catalog could not be saved. The previous snapshot was retained.')+'\n');process.exitCode=1;}
}
if(typeof require!=='undefined'&&require.main===module)void main();
