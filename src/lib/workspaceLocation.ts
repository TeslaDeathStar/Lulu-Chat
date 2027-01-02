import type {SettingsTab} from '../components/SettingsView';
import type {Conversation,ModelProfile} from '../shared/types';
type StorageLike=Pick<Storage,'getItem'|'setItem'|'removeItem'>;
const tabs=new Set<SettingsTab>(['profiles','providers','mcp','shield','appearance']);
export interface WorkspaceLocation{nav:'chat'|'settings';settingsTab:SettingsTab;conversationId:string|null;profileId:string|null}
const key=(account:string)=>'lulu.workspace.location.v1:'+encodeURIComponent(account.trim().toLowerCase());
const id=(value:unknown):string|null=>typeof value==='string'&&value.length>0&&value.length<=200&&!value.startsWith('temporary-')?value:null;
const fallback:WorkspaceLocation={nav:'chat',settingsTab:'profiles',conversationId:null,profileId:null};
const normalize=(x:unknown):WorkspaceLocation=>{
 if(!x||typeof x!=='object'||Array.isArray(x))return {...fallback};
 const a=x as Partial<WorkspaceLocation>;
 return {nav:a.nav==='settings'?'settings':'chat',settingsTab:tabs.has(a.settingsTab as SettingsTab)?a.settingsTab!:fallback.settingsTab,conversationId:id(a.conversationId),profileId:id(a.profileId)};
};
export function readWorkspaceLocation(account:string|undefined,storage?:StorageLike):WorkspaceLocation{
 if(!account)return {...fallback};
 try{const raw=(storage??window.sessionStorage).getItem(key(account));return raw?normalize(JSON.parse(raw)):{...fallback};}catch{return {...fallback};}
}
export function saveWorkspaceLocation(account:string|undefined,value:WorkspaceLocation,storage?:StorageLike):void{
 if(!account)return;
 try{(storage??window.sessionStorage).setItem(key(account),JSON.stringify(normalize(value)));}catch{/* Storage can be unavailable. */}
}
export function clearWorkspaceLocation(account:string|undefined,storage?:StorageLike):void{
 if(!account)return;
 try{(storage??window.sessionStorage).removeItem(key(account));}catch{/* Storage can be unavailable. */}
}
export function resolveWorkspaceLocation(value:WorkspaceLocation,conversations:Conversation[],profiles:ModelProfile[]):WorkspaceLocation{
 const selected=conversations.find(c=>c.id===value.conversationId&&id(c.id));
 const profileId=selected?.profileId??value.profileId;
 return {...value,conversationId:selected?.id??null,profileId:profiles.some(p=>p.id===profileId)?profileId:profiles[0]?.id??null};
}
