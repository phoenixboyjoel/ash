import { z } from 'zod';
import { execute, OWNER_ID, StoreError } from './store';
import { foodInput, type FoodVisit } from './food-types';

const text = (max:number) => z.string().max(max).refine(value=>!value.includes('\0'),'Null characters are not allowed');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value=>{
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0,10)===value;
},'Use a real calendar date');
const verdict = z.enum(['yes','maybe','no','unsure']);
export const foodSchema = z.object({
  channel: z.enum(['restaurant','doordash']),
  restaurant: text(200).trim().min(1,'Add the restaurant or place name'),
  location: text(300).trim(), cuisine: text(100).trim(),
  status: z.enum(['visited','want-to-try']), visitedOn: date.nullable(),
  rating: z.number().int().min(1).max(5).nullable(), wouldReturn: verdict,
  dishes: z.array(z.object({name:text(200).trim().min(1),orderAgain:verdict,notes:text(1500)}).strict()).max(20),
  notes: text(10000), archived: z.boolean(),
}).strict().refine(visit=>visit.status!=='want-to-try'||visit.visitedOn===null,{message:'A place to try does not have a visit date yet',path:['visitedOn']});
const createSchema = z.object({id:z.uuid(),visit:foodSchema}).strict();
const updateSchema = z.object({visit:foodSchema,expectedUpdatedAt:z.iso.datetime({offset:true})}).strict();
function ownerCheck(ownerId:string) { if(ownerId!==OWNER_ID)throw new StoreError('Unknown owner.',403); }

export async function listFoodVisits(ownerId=OWNER_ID):Promise<FoodVisit[]> {
  ownerCheck(ownerId);
  const result=await execute('SELECT payload FROM food_visits WHERE owner_id=? ORDER BY created_at DESC,id',[ownerId]);
  return result.rows.map(row=>JSON.parse(String(row.payload)) as FoodVisit);
}
async function getFoodVisit(id:string,ownerId:string):Promise<FoodVisit|null> {
  const result=await execute('SELECT payload FROM food_visits WHERE id=? AND owner_id=?',[id,ownerId]);
  return result.rows[0]?JSON.parse(String(result.rows[0].payload)):null;
}
export async function createFoodVisit(input:unknown,ownerId=OWNER_ID):Promise<FoodVisit> {
  ownerCheck(ownerId);
  const parsed=createSchema.parse(input);
  const stamp=new Date().toISOString();
  const visit:FoodVisit={...parsed.visit,id:parsed.id,createdAt:stamp,updatedAt:stamp};
  const inserted=await execute('INSERT OR IGNORE INTO food_visits(id,owner_id,payload,created_at,updated_at) VALUES(?,?,?,?,?)',[visit.id,ownerId,JSON.stringify(visit),stamp,stamp]);
  if(inserted.rowsAffected)return visit;
  const existing=await getFoodVisit(parsed.id,ownerId);
  if(existing&&JSON.stringify(foodInput(existing))===JSON.stringify(parsed.visit))return existing;
  throw new StoreError('This entry was already saved with different details. Refresh your food log before retrying.',409);
}
export async function updateFoodVisit(id:string,input:unknown,ownerId=OWNER_ID):Promise<FoodVisit> {
  ownerCheck(ownerId);z.uuid().parse(id);
  const parsed=updateSchema.parse(input);
  const existing=await getFoodVisit(id,ownerId);
  if(!existing)throw new StoreError('Food entry not found.',404);
  if(existing.updatedAt!==parsed.expectedUpdatedAt)throw new StoreError('This food entry changed elsewhere. Close the editor and refresh before editing it again.',409);
  const updatedAt=new Date(Math.max(Date.now(),Date.parse(existing.updatedAt)+1)).toISOString();
  const visit={...existing,...parsed.visit,updatedAt};
  const result=await execute('UPDATE food_visits SET payload=?,updated_at=? WHERE id=? AND owner_id=? AND updated_at=?',[JSON.stringify(visit),updatedAt,id,ownerId,parsed.expectedUpdatedAt]);
  if(!result.rowsAffected)throw new StoreError('This food entry changed elsewhere. Close the editor and refresh before editing it again.',409);
  return visit;
}
