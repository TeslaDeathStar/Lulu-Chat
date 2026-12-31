import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import crypto from 'node:crypto';import http from 'node:http';import {spawn,type ChildProcess} from 'node:child_process';import {WebSocket,WebSocketServer} from 'ws';
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'lulu-provider-eligibility-'));fs.chmodSync(temp,0o700);
const token=crypto.randomBytes(32).toString('hex'),key=crypto.randomBytes(32).toString('hex');
const listen=async(s:http.Server)=>{await new Promise<void>(r=>s.listen(0,'127.0.0.1',r));return (s.address() as {port:number}).port;};
let localCalls=0,liveCalls=0;const upstream=http.createServer((_req,res)=>{localCalls++;res.setHeader('Content-Type','application/x-ndjson');res.end(JSON.stringify({message:{role:'assistant',content:'Local eligible synthetic response'},done:true})+'\n');});const localPort=await listen(upstream),local='http://127.0.0.1:'+localPort;
const wsServer=new WebSocketServer({server:upstream});wsServer.on('connection',ws=>{liveCalls++;ws.on('message',()=>ws.send(JSON.stringify({type:'turn_complete'})));});
const listener=http.createServer();const port=await listen(listener);await new Promise<void>(r=>listener.close(()=>r()));const origin='http://127.0.0.1:'+port;let child:ChildProcess|undefined;
const pause=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function boot(enabled='false',ids=''){child=spawn(process.execPath,['--import','tsx','server.ts'],{env:{...process.env,NODE_ENV:'production',PORT:String(port),LULU_BIND_HOST:'127.0.0.1',LULU_DATA_DIR:temp,LULU_PUBLIC_ORIGIN:origin,LULU_BOOTSTRAP_TOKEN:token,LULU_MCP_HEADER_KEY:key,LULU_GEMINI_ADULT_PROFESSIONAL_ENABLED:enabled,LULU_GEMINI_ELIGIBLE_MEMBER_IDS:ids,LULU_PROVIDER_ORIGINS:local,GEMINI_API_KEY:'',OPENAI_API_KEY:'',MCP_SERVERS_JSON:''},stdio:['ignore','ignore','pipe']});const c=child;let err='';c.stderr?.on('data',d=>err+=d);for(let i=0;i<100;i++){if(c.exitCode!==null)throw Error(err);try{if((await fetch(origin+'/api/auth/status')).ok)return;}catch{}await pause(100);}throw Error('Server unavailable');}
async function stop(){if(child&&child.exitCode===null){const c=child;c.kill('SIGTERM');await new Promise<void>(r=>c.once('exit',()=>r()));}}
async function req(route:string,method='GET',cookie='',body?:unknown){const r=await fetch(origin+route,{method,headers:{'Content-Type':'application/json','X-Requested-With':'LuluChat',Origin:origin,...cookie?{Cookie:cookie}:{}},body:body===undefined?undefined:JSON.stringify(body)});const text=await r.text();return {status:r.status,text,data:r.headers.get('content-type')?.includes('application/json')?JSON.parse(text):null,cookie:r.headers.get('set-cookie')?.split(';')[0]??''};}
function connect(cookie:string,owner:string,id='profile-gemini-live'){return new Promise<{connected:boolean;error?:Record<string,unknown>}>((resolve,reject)=>{const w=new WebSocket(origin.replace('http','ws')+'/ws/live?profileId='+id+'&ownerId='+encodeURIComponent(owner),{origin,headers:{Cookie:cookie}});let error:Record<string,unknown>|undefined,connected=false;const t=setTimeout(()=>{w.terminate();reject(Error('Live timeout'));},4000);w.on('message',b=>{const v=JSON.parse(b.toString());if(v.type==='connected'){connected=true;w.close();}if(v.type==='error')error=v;});w.on('error',reject);w.on('close',()=>{clearTimeout(t);resolve({connected,error});});});}
const creds={username:'qa-admin',password:'Synthetic adult fixture!9',confirmPassword:'Synthetic adult fixture!9'};
try{
 await boot();
 const a=await req('/api/auth/setup','POST','',{...creds,bootstrapToken:token});assert.equal(a.status,201);
 const bInfo={...creds,username:'qa-member-one',role:'member'},cInfo={...creds,username:'qa-member-two',role:'member'};
 assert.equal((await req('/api/auth/users','POST',a.cookie,bInfo)).status,201);assert.equal((await req('/api/auth/users','POST',a.cookie,cInfo)).status,201);
 const b=await req('/api/auth/login','POST','',bInfo),c=await req('/api/auth/login','POST','',cInfo);const admin=a.data.status.userId,member=b.data.status.userId,other=c.data.status.userId;
 for(const actor of [a,b,c]){
  const profiles=(await req('/api/profiles','GET',actor.cookie)).data.profiles;assert.deepEqual(profiles.map((p:any)=>p.providerType),['ollama']);
  assert.equal((await req('/api/models?profileId=profile-gemini-helium','GET',actor.cookie)).status,403);
  assert.equal((await req('/api/voices','GET',actor.cookie)).status,403);
  assert.equal((await req('/api/chat/stream','POST',actor.cookie,{profileId:'profile-gemini-helium',messages:[{role:'user',content:'must not dispatch'}]})).status,403);
  const live=await connect(actor.cookie,actor.data.status.userId);assert.equal(live.connected,false);assert.equal(live.error?.code,'PROVIDER_NOT_ELIGIBLE');
 }
 assert.equal((await req('/api/profiles','POST',a.cookie,{name:'blocked Gemini',providerType:'gemini_api',model:'fixture'})).status,403);
 assert.equal((await req('/api/profiles','POST',a.cookie,{name:'blocked Google alias',providerType:'openai_compatible',model:'fixture',localServiceUrl:'https://generativelanguage.googleapis.com/v1beta/openai'})).status,403);
 assert.equal(liveCalls,0);assert.equal(localCalls,0);
 assert.equal((await req('/api/profiles/profile-local-ollama','PUT',a.cookie,{localServiceUrl:local,model:'fixture-local'})).status,200);
 const localReply=await req('/api/chat/stream','POST',a.cookie,{profileId:'profile-local-ollama',messages:[{role:'user',content:'local model approved'}]});assert.equal(localReply.status,200);assert.match(localReply.text,/Local eligible synthetic response/);assert.equal(localCalls,1);
 await stop();await boot('true',member);
 assert.equal((await req('/api/profiles','GET',a.cookie)).data.profiles.length,3);assert.equal((await req('/api/profiles','GET',b.cookie)).data.profiles.length,3);assert.deepEqual((await req('/api/profiles','GET',c.cookie)).data.profiles.map((p:any)=>p.providerType),['ollama']);
 assert.equal((await req('/api/profiles/profile-gemini-live','PUT',a.cookie,{localServiceUrl:local,model:'synthetic-live-bridge'})).status,200);
 assert.equal((await connect(a.cookie,admin)).connected,true);assert.equal(liveCalls,1);
 assert.equal((await connect(c.cookie,other)).error?.code,'PROVIDER_NOT_ELIGIBLE');assert.equal(liveCalls,1);
 assert.equal((await req('/api/chat/stream','POST',c.cookie,{profileId:'profile-gemini-helium',messages:[{role:'user',content:'blocked'}]})).status,403);
 await stop();await boot('false',member);assert.equal((await req('/api/profiles','GET',b.cookie)).data.profiles.length,1);assert.equal((await connect(a.cookie,admin)).error?.code,'PROVIDER_NOT_ELIGIBLE');assert.equal(liveCalls,1);
 console.log('PASS actual fresh admin/member provider eligibility: default Gemini hidden/403 on direct discovery/text/voice/Live, official alias denied, real local response, explicit adult-deployment flag and immutable selected member only, allowed synthetic Live connection, other member and disabled flag fail closed. No Gemini external call.');
}finally{await stop();for(const w of wsServer.clients)w.terminate();wsServer.close();upstream.closeAllConnections();await new Promise<void>(r=>upstream.close(()=>r()));fs.rmSync(temp,{recursive:true,force:true});}
