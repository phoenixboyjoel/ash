import { open, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { StoreError } from './store';
import type { GameInventoryView } from './ash-studio-resources-types';

const text = (max:number) => z.string().max(max).refine(v=>!v.includes('\0'));
const source = z.object({kind:z.enum(['chat','folder','document','release','owner']),label:text(500),ref:text(2400),date:text(100).nullable().optional()}).strict();
export const gameInventorySchema = z.object({schemaVersion:z.literal(1),compiledAt:z.iso.datetime({offset:true}),
  coverage:z.object({sources:z.array(z.object({label:text(500),count:z.number().int().nonnegative(),scope:text(4000),limitation:text(4000).optional()}).strict()).max(100),limitations:z.array(text(4000)).max(100)}).strict(),
  entries:z.array(z.object({id:text(200).min(1),title:text(500).min(1),aliases:z.array(text(500)).max(100),hook:text(8000),engine:text(200).nullable(),
    status:z.enum(['concept','prototype','playable','released','unknown']),ownerStatus:text(2000).nullable(),asOf:text(100).nullable(),locations:z.array(text(2400)).max(100),
    reusableAssets:z.array(text(2000)).max(100),unknowns:z.array(text(2000)).max(100),notes:text(12000),tags:z.array(text(200)).max(100),sources:z.array(source).min(1).max(200)}).strict()).max(4000),
}).strict().superRefine((value,ctx)=>{if(new Set(value.entries.map(e=>e.id)).size!==value.entries.length)ctx.addIssue({code:'custom',message:'Duplicate inventory identity'});});

/** Registered local data only: no request-selected path, refresh, importer or model. */
export async function getGameInventory(filename = process.env.ASH_GAME_INVENTORY_PATH || path.join(process.cwd(),'data/ash-game-inventory/compiled.private.json')):Promise<GameInventoryView> {
  let file:Awaited<ReturnType<typeof open>>|undefined;
  try {
    if(!path.isAbsolute(filename)||/onedrive|[\0\r\n]/i.test(filename)||/^[\\/]{2}/.test(filename))throw Error();
    const canonical=await realpath(filename),before=await lstat(filename);
    if(path.resolve(canonical).toLowerCase()!==path.resolve(filename).toLowerCase()||!before.isFile()||before.isSymbolicLink()||before.size>12*1024*1024)throw Error();
    file=await open(filename,'r');const info=await file.stat(),after=await lstat(filename);
    if(info.ino!==after.ino||info.dev!==after.dev||after.isSymbolicLink()||info.size>12*1024*1024)throw Error();
    const buffer=Buffer.alloc(12*1024*1024+1);let size=0;
    while(size<buffer.length){const read=await file.read(buffer,size,buffer.length-size,size);if(!read.bytesRead)break;size+=read.bytesRead;}
    if(size>12*1024*1024)throw Error();
    return gameInventorySchema.parse(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,size))));
  } catch { throw new StoreError('The compiled game library is unavailable. No source records were changed.',503); }
  finally {await file?.close();}
}
