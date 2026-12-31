import type {AuthenticatedSessionContext} from './auth.ts';
import type {Conversation,ModelProfile,UserAccountSummary} from '../src/shared/types.ts';
export type StoreOwner=AuthenticatedSessionContext;
export type OwnedConversation=Conversation & {ownerId:string};
export type OwnedProfile=ModelProfile & {ownerId:string};
export type MemoryRecord={id:string;text:string;profileId?:string;createdAt:string;updatedAt:string};
export type OwnedMemory=MemoryRecord & {ownerId:string};
export type QuarantinedRecord={kind:'conversation'|'profile'|'memory'|'unknown';reason:string;record:unknown};
export type OwnershipState={profiles:OwnedProfile[];conversations:OwnedConversation[];memories:OwnedMemory[];quarantine:QuarantinedRecord[]};
export const OWNER_SCHEMA=2;
const object=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x);
const timestamp=(x:unknown)=>typeof x==='string'&&Number.isFinite(Date.parse(x))?Date.parse(x):undefined;
const identifier=(x:unknown):x is string=>typeof x==='string'&&x.length>0&&x.length<=180&&!/[\x00-\x20\x7f]/.test(x);
function legacyOwner(record:Record<string,unknown>,users:UserAccountSummary[]):string|undefined{
 // v1 accepted arbitrary extra body properties; an ownerId found there is not an authenticated binding.
 if(typeof record.ownerUsername!=='string'||!record.ownerUsername.trim())return;
 const matched=users.filter(u=>u.username.toLowerCase()===String(record.ownerUsername).toLowerCase());
 const creation=timestamp(record.createdAt),updated=timestamp(record.updatedAt),accountCreation=matched.length===1?timestamp(matched[0].createdAt):undefined;
 // A deleted and recreated username must not inherit older records.
 if(matched.length!==1||creation===undefined||updated===undefined||accountCreation===undefined||creation<accountCreation||updated<accountCreation||updated<creation||updated>Date.now()+60_000||!identifier(matched[0].id))return;
 return matched[0].id;
}
function identitySet(a:unknown[],scope:(r:Record<string,unknown>)=>string|undefined){
 const counts=new Map<string,number>();
 for(const r of a)if(object(r)&&identifier(r.id)){const k=scope(r);if(k!==undefined)counts.set(k,(counts.get(k)??0)+1)}
 return counts;
}
export function migrateOwnership(raw:Record<string,unknown>,users:UserAccountSummary[]):OwnershipState{
 if(!Array.isArray(raw.profiles)||!Array.isArray(raw.conversations))throw Error('Legacy store ownership schema invalid; preserve original for recovery.');
 const state:OwnershipState={profiles:[],conversations:[],memories:[],quarantine:[]};
 const hold=(kind:QuarantinedRecord['kind'],reason:string,record:unknown)=>state.quarantine.push({kind,reason,record});
 // Original profiles were global, without a trustworthy per-user binding. Preserve, never assign automatically.
 for(const p of raw.profiles)hold('profile','legacy_global_profile_unassigned',p);
 const ids=identitySet(raw.conversations,r=>String(r.id));
 for(const item of raw.conversations){
  if(!object(item)||!identifier(item.id)||ids.get(String(item.id))!==1){hold('conversation','legacy_invalid_or_duplicate_id',item);continue;}
  const ownerId=legacyOwner(item,users);
  if(!ownerId){hold('conversation','legacy_owner_unverified',item);continue;}
  if(typeof item.title!=='string'||!identifier(item.profileId)||!Array.isArray(item.messages)||timestamp(item.createdAt)===undefined||timestamp(item.updatedAt)===undefined){hold('conversation','legacy_invalid_record',item);continue;}
  // Preserve every message, attachment, original ID and timestamp; overwrite the untrusted v1 extra ownerId.
  state.conversations.push({...item,ownerId} as unknown as OwnedConversation);
 }
 if(Object.hasOwn(raw,'memories')){if(Array.isArray(raw.memories))for(const m of raw.memories)hold('memory','legacy_memory_owner_unverified',m);else hold('memory','legacy_memory_schema_unverified',raw.memories);}
 const extra=Object.fromEntries(Object.entries(raw).filter(([k])=>!['schemaVersion','profiles','conversations','memories','mcpServers','builtinConfig'].includes(k)));
 if(Object.keys(extra).length)hold('unknown','legacy_unrecognized_store_fields',extra);
 return state;
}
export function verifyOwnership(raw:Record<string,unknown>):OwnershipState{
 if(!Array.isArray(raw.profiles)||!Array.isArray(raw.conversations)||!Array.isArray(raw.memories)||!Array.isArray(raw.quarantine))throw Error('Store ownership schema invalid; preserve original for recovery.');
 const state:OwnershipState={profiles:[],conversations:[],memories:[],quarantine:[]};
 // Only records in the server-written v2 schema can carry an authoritative immutable ownerId.
 const profiles=raw.profiles,conversations=raw.conversations,memories=raw.memories;
 for(const q of raw.quarantine){if(!object(q)||!['conversation','profile','memory','unknown'].includes(String(q.kind))||typeof q.reason!=='string'||!Object.hasOwn(q,'record'))throw Error('Store quarantine schema invalid; preserve original.');state.quarantine.push(q as QuarantinedRecord);}
 const ids=identitySet(conversations,r=>String(r.id));
 const profileIds=identitySet(profiles,r=>identifier(r.ownerId)?String(r.ownerId)+'\0'+r.id:undefined);
 const memoryIds=identitySet(memories,r=>String(r.id));
 for(const [kind,records] of [['profile',profiles],['conversation',conversations],['memory',memories]] as const){
  for(const r of records){let valid=object(r)&&identifier(r.id)&&identifier(r.ownerId)&&timestamp(r.createdAt)!==undefined&&timestamp(r.updatedAt)!==undefined;
   if(valid&&object(r)){if(kind==='profile')valid=profileIds.get(String(r.ownerId)+'\0'+r.id)===1&&typeof r.name==='string'&&typeof r.systemPrompt==='string'&&typeof r.providerType==='string'&&typeof r.model==='string'&&typeof r.voiceName==='string'&&typeof r.localServiceUrl==='string';else if(kind==='conversation')valid=ids.get(String(r.id))===1&&typeof r.title==='string'&&identifier(r.profileId)&&Array.isArray(r.messages);else valid=memoryIds.get(String(r.id))===1&&typeof r.text==='string'&&r.text.length>0&&r.text.length<=8192&&(r.profileId===undefined||identifier(r.profileId));}
   if(!valid){state.quarantine.push({kind,reason:'v2_invalid_or_ambiguous_owner_record',record:r});continue;}
   if(kind==='profile')state.profiles.push(r as OwnedProfile);else if(kind==='conversation')state.conversations.push(r as OwnedConversation);else state.memories.push(r as OwnedMemory);
  }
 }
 const extra=Object.fromEntries(Object.entries(raw).filter(([k])=>!['schemaVersion','profiles','conversations','memories','quarantine','mcpServers','builtinConfig'].includes(k)));
 if(Object.keys(extra).length)state.quarantine.push({kind:'unknown',reason:'v2_unrecognized_store_fields',record:extra});
 return state;
}
export function reservedConversationId(state:OwnershipState,id:string):boolean{return state.quarantine.some(q=>q.kind==='conversation'&&object(q.record)&&q.record.id===id);}
export function stripOwner<T extends {ownerId:string}>(record:T):Omit<T,'ownerId'>{const {ownerId:_ownerId,...rest}=structuredClone(record);return rest;}
