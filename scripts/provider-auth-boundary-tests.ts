import assert from 'node:assert/strict';
import {spawn,type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import {fetchAuthStatus,fetchUpstreamModels,fetchVoices,setUnauthorizedHandler,type UnauthorizedReason} from '../src/lib/api.ts';

const baseline=process.argv.includes('--expect-baseline');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'lulu-provider-auth-qa-'));
const data=path.join(root,'data');fs.mkdirSync(data,{mode:0o700});
const bootstrap=crypto.randomBytes(32).toString('hex');
const listener=net.createServer();
await new Promise<void>(r=>listener.listen(0,'127.0.0.1',r));
const address=listener.address();assert.ok(address&&typeof address!=='string');const port=address.port;
await new Promise<void>(r=>listener.close(()=>r()));
const origin='http://127.0.0.1:'+port;
let fixtureHits=0;const fixture=http.createServer((_req,res)=>{fixtureHits++;res.statusCode=401;res.setHeader('Content-Type','application/json');res.setHeader('X-Lulu-Auth-Block','AUTH_REQUIRED');res.end(JSON.stringify({error:{message:'Fixture provider credential denied.',code:'AUTH_REQUIRED'}}));});
await new Promise<void>(r=>fixture.listen(0,'127.0.0.1',r));const fa=fixture.address();assert.ok(fa&&typeof fa!=='string');const fixtureOrigin='http://127.0.0.1:'+fa.port;
const transport=globalThis.fetch.bind(globalThis);
let child:ChildProcess|undefined,cookie='';
const observed:UnauthorizedReason[]=[];
let lastResponse:{status:number;marker:string|null;body:string}|undefined;
const checked=async(fn:()=>Promise<unknown>,status:number,code?:string)=>{
 const error=await fn().then(()=>null,e=>e);assert.ok(error instanceof Error);assert.equal((error as any).status,status);if(code)assert.equal((error as any).code,code);
 assert.equal(lastResponse?.status,status);
 return error;
};
async function boot(){
 const env={...process.env,NODE_ENV:'production',PORT:String(port),LULU_DATA_DIR:data,LULU_BOOTSTRAP_TOKEN:bootstrap,LULU_PUBLIC_ORIGIN:origin,LULU_PROVIDER_ORIGINS:fixtureOrigin,LULU_GEMINI_ADULT_PROFESSIONAL_ENABLED:'true',GEMINI_API_KEY:'',GOOGLE_API_KEY:'',OPENAI_API_KEY:'',MCP_SERVERS_JSON:'',LULU_TRUST_PROXY:''};
 child=spawn(process.execPath,['--import','tsx','server.ts'],{env,stdio:['ignore','pipe','pipe']});const p=child;let logs='';p.stderr?.on('data',d=>logs+=String(d));p.stdout?.on('data',d=>logs+=String(d));
 for(let i=0;i<150;i++){if(p.exitCode!==null)throw Error('Server failed: '+logs.slice(0,800));try{if((await transport(origin+'/api/auth/status')).ok)return;}catch{}await new Promise(r=>setTimeout(r,100));}throw Error('Readiness timeout');
}
async function stop(){if(child&&child.exitCode===null){const p=child;child=undefined;p.kill('SIGTERM');await new Promise<void>(r=>p.once('exit',()=>r()));}}
async function req(route:string,method='GET',body?:unknown){
 const response=await transport(origin+route,{method,headers:{'Content-Type':'application/json','X-Requested-With':'LuluChat',Origin:origin,...cookie?{Cookie:cookie}:{}},body:body===undefined?undefined:JSON.stringify(body)});
 const json=await response.json();return {status:response.status,data:json,cookie:response.headers.get('set-cookie')?.split(';')[0]??''};
}
globalThis.fetch=async(input,init={})=>{
 const url=new URL(String(input),origin);assert.equal(url.origin,origin);
 const headers=new Headers(init.headers);if(cookie)headers.set('Cookie',cookie);
 const response=await transport(url,{...init,headers});
 lastResponse={status:response.status,marker:response.headers.get('X-Lulu-Auth-Block'),body:await response.clone().text()};
 return response;
};
setUnauthorizedHandler(reason=>observed.push(reason));
try {
 await boot();
 await checked(()=>fetchUpstreamModels('profile-gemini-helium'),403,'AUTH_NOT_INITIALIZED');assert.deepEqual(observed.splice(0),['not_initialized']);
 if(!baseline)assert.equal(lastResponse?.marker,'AUTH_NOT_INITIALIZED');
 const setup=await req('/api/auth/setup','POST',{username:'qa-provider-auth',password:'Synthetic Boundary QA!9',confirmPassword:'Synthetic Boundary QA!9',bootstrapToken:bootstrap});assert.equal(setup.status,201);cookie=setup.cookie;
 assert.equal((await fetchAuthStatus()).authenticated,true);
 for(const operation of [()=>fetchUpstreamModels('profile-gemini-helium'),()=>fetchVoices('profile-gemini-live')]){
  await checked(operation,401,'MISSING_GEMINI_API_KEY');assert.equal(lastResponse?.marker,null);
  assert.deepEqual(observed.splice(0),baseline?['unauthenticated']:[]);
  assert.equal((await fetchAuthStatus()).authenticated,true);
 }
 const local=await req('/api/profiles','POST',{name:'Fixture unauthorized provider',providerType:'openai_compatible',localServiceUrl:fixtureOrigin,model:'fixture'});
 assert.equal(local.status,201);
 await checked(()=>fetchUpstreamModels(local.data.profile.id),401);assert.equal(fixtureHits,1);
 assert.equal(lastResponse?.marker,null);assert.deepEqual(observed.splice(0),baseline?['unauthenticated']:[]);assert.equal((await fetchAuthStatus()).authenticated,true);
 // The genuine middleware must still lock a revoked session.
 await req('/api/auth/logout','POST');await checked(()=>fetchUpstreamModels('profile-gemini-helium'),401,'AUTH_REQUIRED');
 assert.deepEqual(observed.splice(0),['unauthenticated']);if(!baseline)assert.equal(lastResponse?.marker,'AUTH_REQUIRED');
 const login=await req('/api/auth/login','POST',{username:'qa-provider-auth',password:'Synthetic Boundary QA!9'});assert.equal(login.status,200);cookie=login.cookie;
 // Backdate only this synthetic session in its disposable auth data, then restart.
 await stop();const authPath=path.join(data,'auth.json');const state=JSON.parse(fs.readFileSync(authPath,'utf8'));for(const session of state.sessions)session.lastActivityAt=Date.now()-2*60*60_000;fs.writeFileSync(authPath,JSON.stringify(state),{mode:0o600});
 await boot();await checked(()=>fetchVoices('profile-gemini-live'),401,'SESSION_IDLE_EXPIRED');assert.deepEqual(observed.splice(0),['idle']);if(!baseline)assert.equal(lastResponse?.marker,'SESSION_IDLE_EXPIRED');
 console.log(baseline?'REPRODUCED: provider missing-key/401 invokes global logout although actual session remains authenticated; real setup/logout/idle checks also confirmed.':'PASS actual public app + client module: missing Gemini model/voice and upstream 401 remain local errors, genuine setup/logout/idle auth events still notify; no paid/network provider invocation.');
}finally{setUnauthorizedHandler(null);globalThis.fetch=transport;await stop();await new Promise<void>(r=>fixture.close(()=>r()));fs.rmSync(root,{recursive:true,force:true});}
