process.env.LULU_GEMINI_ADULT_PROFESSIONAL_ENABLED='true';
import assert from 'node:assert/strict';
import {spawn,type ChildProcess} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import WebSocket from 'ws';
const base=fs.mkdtempSync(path.join(os.tmpdir(),'lulu-public-security-'));
const data=path.join(base,'data');fs.mkdirSync(data,{mode:0o700});
const bootstrap=crypto.randomBytes(32).toString('hex'), key=crypto.randomBytes(32).toString('hex');
const headerSecret='QA-'+crypto.randomBytes(24).toString('hex');
const listener=net.createServer();await new Promise<void>(r=>listener.listen(0,'127.0.0.1',r));
const port=(listener.address() as net.AddressInfo).port;await new Promise<void>(r=>listener.close(()=>r()));
const origin='http://127.0.0.1:'+port;
let child:ChildProcess|undefined;
async function boot(vaultKey=key){
  child=spawn(process.execPath,['--import','tsx','server.ts'],{env:{...process.env,NODE_ENV:'production',PORT:String(port),LULU_DATA_DIR:data,LULU_BOOTSTRAP_TOKEN:bootstrap,LULU_MCP_HEADER_KEY:vaultKey,LULU_PUBLIC_ORIGIN:origin,LULU_PROVIDER_ORIGINS:'',GEMINI_API_KEY:'',OPENAI_API_KEY:'',MCP_SERVERS_JSON:'',LULU_TRUST_PROXY:''},stdio:['ignore','pipe','pipe']});
  const c=child;let errors='';c.stderr?.on('data',d=>errors+=d.toString());
  for(let i=0;i<80;i++){await new Promise(r=>setTimeout(r,100));if(c.exitCode!==null)throw Error('Server stopped: '+errors.slice(0,500));try{if((await fetch(origin+'/api/auth/status')).ok)return;}catch{}}
  throw Error('Server did not start.');
}
async function stop(){const c=child;if(!c||c.exitCode!==null)return;c.kill('SIGTERM');await new Promise<void>(r=>c.once('exit',()=>r()));}
async function req(route:string,method='GET',cookie='',body?:unknown,requestOrigin=origin){
  const r=await fetch(origin+route,{method,headers:{'Content-Type':'application/json','X-Requested-With':'LuluChat',Origin:requestOrigin,...cookie?{Cookie:cookie}:{}},body:body===undefined?undefined:JSON.stringify(body)});
  return {status:r.status,text:await r.text(),cookie:r.headers.get('set-cookie')?.split(';')[0]??''};
}
const user={username:'qa-admin',password:'Synthetic QA password!9',confirmPassword:'Synthetic QA password!9'};
function wsStatus(cookie:string,originVal:string){return new Promise<number>((ok,no)=>{const w=new WebSocket(origin.replace('http','ws')+'/ws/live?profileId=not-found',{origin:originVal,headers:{Cookie:cookie}});w.on('unexpected-response',(_,r)=>{r.resume();ok(r.statusCode??0);});w.on('open',()=>{w.close();ok(101);});w.on('error',no);});}
try{
 await boot();
 assert.equal((await req('/api/auth/setup','POST','',user)).status,403);
 assert.equal((await req('/api/auth/setup','POST','',{...user,bootstrapToken:'wrong'})).status,403);
 const admin=await req('/api/auth/setup','POST','',{...user,bootstrapToken:bootstrap});assert.equal(admin.status,201);
 assert.equal((await req('/api/auth/setup','POST','',{...user,bootstrapToken:bootstrap})).status,409);
 const member={username:'qa-member',password:'Synthetic member!9',confirmPassword:'Synthetic member!9',role:'member'};
 assert.equal((await req('/api/auth/users','POST',admin.cookie,member)).status,201);
 const mem=await req('/api/auth/login','POST','',member);assert.equal(mem.status,200);
 assert.equal((await req('/api/mcp/servers','GET',mem.cookie)).status,403);
 assert.equal((await req('/api/mcp/servers','POST',mem.cookie,{name:'not-authorized'})).status,403);
 assert.equal((await req('/api/profiles','POST',mem.cookie,{name:'not-authorized'})).status,403);
 assert.equal((await req('/api/tools/builtin-config','GET',mem.cookie)).status,403);
 assert.equal((await req('/api/tools/approve','POST',mem.cookie,{approvalId:'fake',decision:'approve'})).status,403);
 const tools=await req('/api/tools','GET',mem.cookie);assert.equal(tools.status,200);assert.deepEqual(JSON.parse(tools.text),{servers:[],tools:[],builtinTools:[],pendingApprovals:[]});
 assert.equal((await req('/api/auth/status','GET',admin.cookie,undefined,'https://evil.invalid')).status,403);
 assert.equal(await wsStatus(admin.cookie,'https://evil.invalid'),403);
 assert.equal(await wsStatus('',origin),401);
 assert.equal(await wsStatus(admin.cookie,origin),101);
 const created=await req('/api/mcp/servers','POST',admin.cookie,{name:'QA disabled',transport:'http',url:'http://127.0.0.1:65534',headers:{Authorization:headerSecret},enabled:false});
 assert.equal(created.status,201);assert(!created.text.includes(headerSecret));const id=JSON.parse(created.text).server.id;
 assert(!('headers' in JSON.parse(created.text).server));
 const listing=await req('/api/mcp/servers','GET',admin.cookie);assert.equal(listing.status,200);assert(!listing.text.includes(headerSecret));
 const disk=fs.readFileSync(path.join(data,'store.json'),'utf8');assert(!disk.includes(headerSecret));assert(JSON.parse(disk).mcpServers[0].sealedHeaders);assert.equal(fs.statSync(path.join(data,'store.json')).mode&0o777,0o600);
 assert.equal((await req('/api/mcp/servers/'+id,'PUT',admin.cookie,{url:'https://evil.invalid'})).status,400);
 await stop();await boot();
 const after=await req('/api/mcp/servers','GET',admin.cookie);assert.equal(after.status,200);assert(!after.text.includes(headerSecret));assert.equal(JSON.parse(after.text).servers[0].id,id);
 const now=new Date().toISOString();
 const conv={id:'qa-owner-thread',profileId:'profile-gemini-helium',title:'Synthetic admin chat',messages:[],createdAt:now,updatedAt:now};
 assert.equal((await req('/api/conversations','POST',admin.cookie,conv)).status,201);
 assert.equal((await req('/api/conversations/qa-owner-thread','PUT',mem.cookie,conv)).status,404);
 assert.equal((await req('/api/conversations/qa-owner-thread','DELETE',mem.cookie)).status,404);
 assert.equal(JSON.parse((await req('/api/conversations','GET',mem.cookie)).text).conversations.length,0);
 const memberConv={...conv,id:'qa-member-thread',title:'Synthetic member chat'};
 assert.equal((await req('/api/conversations','POST',mem.cookie,memberConv)).status,201);
 const adminMemory=await req('/api/memories','POST',admin.cookie,{text:'Synthetic administrator memory'});
 assert.equal(adminMemory.status,201);const memoryId=JSON.parse(adminMemory.text).memory.id;
 assert.equal((await req('/api/memories/'+memoryId,'PUT',mem.cookie,{text:'forbidden'})).status,404);
 assert.equal((await req('/api/memories/'+memoryId,'DELETE',mem.cookie)).status,404);
 assert.deepEqual(JSON.parse((await req('/api/memories','GET',mem.cookie)).text).memories,[]);
 assert.equal((await req('/api/memories','POST',mem.cookie,{text:'Synthetic member memory'})).status,201);
 assert.equal((await req('/api/auth/audit','GET',mem.cookie)).status,403);
 assert.equal((await req('/api/models?profileId=profile-local-ollama','GET',mem.cookie)).status,403);
 assert.equal((await req('/api/profiles','POST',admin.cookie,{name:'Unapproved local',providerType:'ollama',localServiceUrl:'http://127.0.0.1:65534'})).status,400);
 const custom=await req('/api/profiles','POST',admin.cookie,{name:'Synthetic private admin profile',providerType:'gemini_api',model:'synthetic-only',systemPrompt:'Synthetic administrator data',localServiceUrl:''});
 assert.equal(custom.status,201);assert(!((await req('/api/profiles','GET',mem.cookie)).text.includes('Synthetic private admin profile')));
 const wipe=await req('/api/auth/wipe','POST',admin.cookie);assert.equal(wipe.status,200);
 assert.equal((await req('/api/conversations','GET',admin.cookie)).status,401);
 assert.equal(JSON.parse((await req('/api/conversations','GET',mem.cookie)).text).conversations[0].id,'qa-member-thread');
 assert.equal(JSON.parse((await req('/api/memories','GET',mem.cookie)).text).memories[0].text,'Synthetic member memory');
 const logout=await req('/api/auth/logout','POST',mem.cookie);assert.equal(logout.status,200);
 assert.equal((await req('/api/tools','GET',mem.cookie)).status,401);
 await stop();
 let denied=false;try{await boot('');}catch{denied=true;}assert(denied,'missing decryption key must prevent startup');
 console.log('PASS real HTTP admin/member, one-time bootstrap, forged origin + WS denial, anonymous WS, no member tools, encrypted header redaction/restart, missing key fail-closed, logout session denial');
}finally{await stop();fs.rmSync(base,{recursive:true,force:true});}
