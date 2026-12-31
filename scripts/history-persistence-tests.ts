import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import {spawn,type ChildProcess} from 'node:child_process';
import {ConversationWriter,type HistoryWriteState} from '../src/lib/conversationWriter.ts';
import type {Conversation} from '../src/shared/types.ts';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'lulu-history-qa-'));fs.chmodSync(root,0o700);
const token=crypto.randomBytes(32).toString('hex'),key=crypto.randomBytes(32).toString('hex');
const listener=net.createServer();await new Promise<void>(r=>listener.listen(0,'127.0.0.1',r));const port=(listener.address() as net.AddressInfo).port;await new Promise<void>(r=>listener.close(()=>r()));const origin='http://127.0.0.1:'+port;
let child:ChildProcess|undefined;
async function boot(){child=spawn(process.execPath,['--import','tsx','server.ts'],{env:{...process.env,NODE_ENV:'production',PORT:String(port),LULU_BIND_HOST:'127.0.0.1',LULU_DATA_DIR:root,LULU_PUBLIC_ORIGIN:origin,LULU_BOOTSTRAP_TOKEN:token,LULU_MCP_HEADER_KEY:key,GEMINI_API_KEY:'',OPENAI_API_KEY:'',MCP_SERVERS_JSON:''},stdio:['ignore','ignore','pipe']});const c=child;let err='';c.stderr?.on('data',d=>err+=d);for(let i=0;i<100;i++){if(c.exitCode!==null)throw Error(err);try{if((await fetch(origin+'/api/auth/status')).ok)return;}catch{}await new Promise(r=>setTimeout(r,100));}throw Error('Server start timed out');}
async function stop(){if(child&&child.exitCode===null){const c=child;c.kill('SIGTERM');await new Promise<void>(r=>c.once('exit',()=>r()));}}
async function req(route:string,method='GET',cookie='',body?:unknown,owner?:string,revision?:string|null,signal?:AbortSignal){
 const r=await fetch(origin+route,{method,headers:{'Content-Type':'application/json','X-Requested-With':'LuluChat',Origin:origin,...cookie?{Cookie:cookie}:{},...owner?{'X-Lulu-Conversation-Owner':owner}:{},...revision!==undefined?{'X-Lulu-History-Revision':revision??'new'}:{}},body:body===undefined?undefined:JSON.stringify(body),signal});return {status:r.status,data:await r.json(),cookie:r.headers.get('set-cookie')?.split(';')[0]??''};
}
const pause=(ms:number)=>new Promise(r=>setTimeout(r,ms));
try{
 await boot();
 const credentials={username:'history-admin',password:'Synthetic History QA pass!9',confirmPassword:'Synthetic History QA pass!9'};
 const a=await req('/api/auth/setup','POST','',{...credentials,bootstrapToken:token});assert.equal(a.status,201);
 const member={...credentials,username:'history-member',role:'member'};assert.equal((await req('/api/auth/users','POST',a.cookie,member)).status,201);
 const b=await req('/api/auth/login','POST','',member);assert.equal(b.status,200);
 const owner=a.data.status.userId,other=b.data.status.userId,profiles=(await req('/api/profiles','GET',a.cookie)).data.profiles,profile=profiles[0].id;
 const now=new Date().toISOString(),base:Conversation={id:'conv-qa-history',title:'History regression',profileId:profile,createdAt:now,updatedAt:now,messages:[{id:'msg-1',role:'user',content:'first typed message',status:'completed',createdAt:now}]};
 let state:HistoryWriteState={pending:0,unsaved:0,error:null},calls=0,busy=0,maxBusy=0,fail=false,cookie=a.cookie;
 const writer=new ConversationWriter(async(snapshot,expected,rev,signal)=>{
  calls++;busy++;maxBusy=Math.max(busy,maxBusy);
  try{
   if(fail)throw Error('Simulated transport unavailable');
   const r=await req('/api/conversations/'+snapshot.id,'PUT',cookie,snapshot,expected,rev,signal);
   if(r.status!==200)throw Error(r.data.error);
   await pause(25);return r.data.conversation;
  }finally{busy--;}
 },async(id,expected,rev,signal)=>{const r=await req('/api/conversations/'+id,'DELETE',cookie,undefined,expected,rev,signal);if(r.status!==200)throw Error(r.data.error);},s=>state=s);
 const scope=writer.reset(owner)!;
 const reply:Conversation={...base,messages:[...base.messages,{id:'msg-2',role:'assistant',content:'verified answer',status:'completed',createdAt:now}]};
 const continued:Conversation={...reply,messages:[...reply.messages,{id:'msg-3',role:'user',content:'second turn',status:'completed',createdAt:now}]};
 await Promise.all([writer.save(scope,base),writer.save(scope,reply),writer.save(scope,continued)]);await writer.flush(scope);
 assert.equal(maxBusy,1);assert.equal(calls,3);assert.equal(state.unsaved,0);
 const saved=(await req('/api/conversations','GET',a.cookie,undefined,owner)).data.conversations[0];assert.equal(saved.id,base.id);assert.deepEqual(saved.messages.map((m:any)=>m.content),continued.messages.map(m=>m.content));
 assert.equal((await req('/api/conversations','GET',b.cookie,undefined,owner)).status,403);
 assert.equal((await req('/api/conversations/'+base.id,'PUT',b.cookie,continued,owner,saved.updatedAt)).status,403);
 assert.equal((await req('/api/conversations','GET',b.cookie,undefined,other)).data.conversations.length,0);
 // CAS protects a second tab from overwriting newer committed history.
 const later:Conversation={...continued,messages:[...continued.messages,{id:'msg-4',role:'assistant',content:'newer tab answer',status:'completed' as const,createdAt:now}]};
 const otherTab=await req('/api/conversations/'+base.id,'PUT',a.cookie,later,owner,saved.updatedAt);assert.equal(otherTab.status,200);assert.notEqual(otherTab.data.conversation.updatedAt,saved.updatedAt);
 const conflict=await req('/api/conversations/'+base.id,'PUT',a.cookie,reply,owner,saved.updatedAt);assert.equal(conflict.status,409);
 assert.equal((await req('/api/conversations/'+base.id,'DELETE',a.cookie,undefined,owner,saved.updatedAt)).status,409);
 await assert.rejects(writer.save(scope,continued),/changed in another session/);assert.equal(state.unsaved,1);assert.match(state.error??'',/changed/);
 assert.equal((await req('/api/conversations','GET',a.cookie)).data.conversations[0].messages.length,4);
 // Reload/reopen, retain failed write and retry without duplicate conversation.
 await stop();await boot();const reloaded=(await req('/api/conversations','GET',a.cookie)).data.conversations;assert.equal(reloaded[0].messages.length,4);
 const reopened=writer.reset(owner,reloaded)!;const fifth:Conversation={...later,messages:[...later.messages,{id:'msg-5',role:'user',content:'after restart',status:'completed' as const,createdAt:now}]};
 fail=true;await assert.rejects(writer.save(reopened,fifth),/transport unavailable/);assert.equal(state.unsaved,1);assert.match(state.error??'',/transport/);
 fail=false;await writer.retry(reopened);await writer.flush(reopened);assert.equal(state.unsaved,0);
 assert.equal((await req('/api/conversations','GET',a.cookie)).data.conversations[0].messages.length,5);
 // Account reset invalidates queued writes and stale acknowledgements.
 const before=calls;const stale1=writer.save(reopened,fifth),stale2=writer.save(reopened,fifth);cookie=b.cookie;writer.reset(other,[]);await Promise.allSettled([stale1,stale2]);assert.equal(calls,before);
 assert.equal((await req('/api/conversations','GET',b.cookie)).data.conversations.length,0);
 assert.equal((await req('/api/conversations','GET',a.cookie)).data.conversations[0].messages.length,5);
 cookie=a.cookie;const loaded=(await req('/api/conversations','GET',a.cookie)).data.conversations;const deleteScope=writer.reset(owner,loaded)!;
 await writer.delete(deleteScope,base.id);assert.equal((await req('/api/conversations','GET',a.cookie)).data.conversations.length,0);
 console.log('PASS real HTTP serialized history create/update/continue, max one write in flight, immutable owner, cross-tab CAS conflict/delete denial, restart/reopen/retry, stale account queue cancellation and confirmed delete.');
}finally{await stop();fs.rmSync(root,{recursive:true,force:true});}
