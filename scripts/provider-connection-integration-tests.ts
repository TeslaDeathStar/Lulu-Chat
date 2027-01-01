import assert from 'node:assert/strict';
import {spawn,type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
const base=fs.mkdtempSync(path.join(os.tmpdir(),'lulu-provider-qa-')),data=path.join(base,'data');fs.mkdirSync(data,{mode:0o700});
const bootstrap=crypto.randomBytes(32).toString('hex'),key=crypto.randomBytes(32).toString('hex');
const listener=net.createServer();await new Promise<void>(r=>listener.listen(0,'127.0.0.1',r));const port=(listener.address() as net.AddressInfo).port;await new Promise<void>(r=>listener.close(()=>r()));const origin='http://127.0.0.1:'+port;
let fixtureHits=0;const fixture=http.createServer((req,res)=>{fixtureHits++;assert.equal(req.url,'/api/tags');assert.equal(req.headers.authorization,undefined);res.setHeader('Content-Type','application/json');res.end(JSON.stringify({models:[{name:'synthetic-model:qa'}]}));});
await new Promise<void>(r=>fixture.listen(0,'127.0.0.1',r));const fixtureOrigin='http://127.0.0.1:'+(fixture.address() as net.AddressInfo).port;
let child:ChildProcess|undefined;
async function boot(eligible=true){const env={...process.env,NODE_ENV:'production',PORT:String(port),LULU_DATA_DIR:data,LULU_BOOTSTRAP_TOKEN:bootstrap,LULU_MCP_HEADER_KEY:key,LULU_PUBLIC_ORIGIN:origin,LULU_PROVIDER_ORIGINS:fixtureOrigin,LULU_GEMINI_ADULT_PROFESSIONAL_ENABLED:String(eligible),GEMINI_API_KEY:'',OPENAI_API_KEY:'',MCP_SERVERS_JSON:'',LULU_TRUST_PROXY:''};child=spawn(process.execPath,['--import','tsx','server.ts'],{env,stdio:['ignore','pipe','pipe']});const c=child;let err='';c.stderr?.on('data',d=>err+=d);for(let i=0;i<120;i++){await new Promise(r=>setTimeout(r,100));if(c.exitCode!==null)throw Error('Server failed: '+err.slice(0,800));try{if((await fetch(origin+'/api/auth/status')).ok)return;}catch{}}throw Error('Server failed to start.');}
async function stop(){if(child&&child.exitCode===null){const c=child;c.kill('SIGTERM');await new Promise<void>(r=>c.once('exit',()=>r()));}}
const secrets=['syntheticQAkey-'+crypto.randomUUID(),'syntheticQAkey-'+crypto.randomUUID(),'syntheticQAkey-'+crypto.randomUUID()];
async function req(url:string,method='GET',cookie='',body?:unknown,requestOrigin=origin){const r=await fetch(origin+url,{method,headers:{'Content-Type':'application/json','X-Requested-With':'LuluChat',Origin:requestOrigin,...cookie?{Cookie:cookie}:{}},body:body===undefined?undefined:JSON.stringify(body)});const raw=await r.text();for(const secret of secrets)assert(!raw.includes(secret),'Credential exposed in HTTP response.');return {status:r.status,data:JSON.parse(raw),cookie:r.headers.get('set-cookie')?.split(';')[0]??''};}
const adminUser={username:'qa-admin',password:'Synthetic QA password!9',confirmPassword:'Synthetic QA password!9'};
const memberUser={username:'qa-member',password:'Synthetic QA member!9',confirmPassword:'Synthetic QA member!9',role:'member'};
const admin2User={...adminUser,username:'qa-admin2',role:'admin'};
const url='/api/model-providers',gemini='https://generativelanguage.googleapis.com';
const def=(name:string,credential:string)=>({type:'gemini_api',name,endpoint:gemini,credential});
const createProfile=(name:string,providerConnectionId:string,endpoint:string,providerType='ollama',availableToMembers=false)=>({name,providerConnectionId,localServiceUrl:endpoint,providerType,model:'synthetic-model:qa',availableToMembers});
try{
 await boot();const admin=await req('/api/auth/setup','POST','',{...adminUser,bootstrapToken:bootstrap});assert.equal(admin.status,201);const a=admin.cookie;
 for(const u of [memberUser,admin2User])assert.equal((await req('/api/auth/users','POST',a,u)).status,201);
 const member=(await req('/api/auth/login','POST','',memberUser)).cookie,admin2=(await req('/api/auth/login','POST','',admin2User)).cookie;
 assert.equal((await req(url,'GET',member)).status,403);assert.equal((await req(url,'POST',member,def('unauthorized',secrets[0]))).status,403);
 const p1=await req(url,'POST',a,def('Gemini Work',secrets[0])),p2=await req(url,'POST',a,def('Gemini Study',secrets[1]));assert.equal(p1.status,201,JSON.stringify(p1.data));assert.equal(p2.status,201,JSON.stringify(p2.data));const g1=p1.data.provider.id,g2=p2.data.provider.id;assert.notEqual(g1,g2);assert.equal(p1.data.provider.credentialSource,'connection');
 assert.equal((await req(url,'POST',a,def('Gemini Three',secrets[2]))).status,400);assert.equal((await req(url,'POST',a,{...def('wrong',secrets[2]),endpoint:'https://example.invalid'})).status,400);
 const otherRows=(await req(url,'GET',admin2)).data.providers;assert(!otherRows.some((r:any)=>r.id===g1||r.id===g2));assert.equal((await req(url+'/'+g1,'PUT',admin2,{enabled:false})).status,400);
 assert.equal((await req('/api/profiles','POST',admin2,createProfile('stolen',g1,gemini,'gemini_api'))).status,400);
 assert.equal((await req(url,'POST',a,{type:'openai_compatible',name:'Cloud cap alias',endpoint:'https://api.openai.com',approvedOrigin:'https://api.openai.com'})).status,400);assert.equal((await req(url,'POST',a,{type:'openai_compatible',name:'Gemini cap alias',endpoint:gemini+'/v1beta/openai',approvedOrigin:gemini})).status,400);
 for(const bad of ['http://127.0.0.1:9000','http://169.254.169.254','file:///tmp/blah','https://user:pass@example.invalid','https://example.invalid/?api_key=bad'])assert.equal((await req(url,'POST',a,{name:'bad',type:'ollama',endpoint:bad,approvedOrigin:bad})).status,400,bad);
 const lan1='http://10.12.34.56:11434',lan2='http://10.12.34.57:11434';
 assert.equal((await req(url,'POST',a,{name:'Ollama missing approval',type:'ollama',endpoint:lan1})).status,400);
 assert.equal((await req(url,'POST',a,{name:'Bad HTTP credential',type:'ollama',endpoint:lan1,approvedOrigin:lan1,credential:secrets[2]})).status,400);
 const o1=await req(url,'POST',a,{name:'Ollama room 1',type:'ollama',endpoint:lan1,approvedOrigin:lan1}),o2=await req(url,'POST',a,{name:'Ollama room 2',type:'ollama',endpoint:lan2,approvedOrigin:lan2});assert.equal(o1.status,201,JSON.stringify(o1.data));assert.equal(o2.status,201,JSON.stringify(o2.data));const id1=o1.data.provider.id,id2=o2.data.provider.id;assert.notEqual(id1,id2);
 assert.equal((await req('/api/profiles','POST',a,createProfile('wrong',id1,lan2))).status,400);
 const prof1=await req('/api/profiles','POST',a,createProfile('Ollama 1 shared',id1,lan1,'ollama',true));assert.equal(prof1.status,201,JSON.stringify(prof1.data));const prof2=await req('/api/profiles','POST',a,createProfile('Ollama 2 private',id2,lan2));assert.equal(prof2.status,201,JSON.stringify(prof2.data));assert.notEqual(prof1.data.profile.id,prof2.data.profile.id);
 const listed=(await req('/api/profiles','GET',member)).data.profiles;assert.deepEqual(listed.map((p:any)=>p.id),[prof1.data.profile.id]);assert.equal((await req('/api/profiles','POST',member,createProfile('unauthorized',id1,lan1))).status,403);
 assert.equal((await req('/api/models?profileId='+prof2.data.profile.id,'GET',member)).status,404);
 assert.equal((await req('/api/profiles/'+prof1.data.profile.id,'PUT',a,{availableToMembers:false})).status,200);assert.deepEqual((await req('/api/profiles','GET',member)).data.profiles,[]);
 const legacy=await req('/api/profiles','POST',a,{name:'legacy loopback fixture',providerType:'ollama',localServiceUrl:fixtureOrigin,model:'synthetic-model:qa'});assert.equal(legacy.status,201);
 const legacyRow=(await req(url,'GET',a)).data.providers.find((p:any)=>p.endpoint===fixtureOrigin);assert(legacyRow);
 const tested=await req(url+'/'+legacyRow.id+'/test','POST',a,{});assert.equal(tested.status,200,JSON.stringify(tested.data));assert.equal(tested.data.provider.lastTest.ok,true);assert.deepEqual(tested.data.provider.lastTest.models,['synthetic-model:qa']);assert.equal(fixtureHits,1);
 const revoked=await req(url+'/'+g1,'PUT',a,{credential:null});assert.equal(revoked.status,200);assert.equal(revoked.data.provider.enabled,false);assert.equal(revoked.data.provider.credentialConfigured,false);
 assert.equal((await req(url+'/'+g1,'PUT',a,{enabled:true})).status,400);
 const replaced=await req(url+'/'+g1,'PUT',a,{credential:secrets[2],enabled:true});assert.equal(replaced.status,200);assert.equal(replaced.data.provider.credentialConfigured,true);
 const stored=fs.readFileSync(path.join(data,'provider-connections.json'),'utf8');for(const secret of secrets)assert(!stored.includes(secret));assert.equal(fs.statSync(path.join(data,'provider-connections.json')).mode&0o777,0o600);assert.equal(fs.statSync(path.join(data,'provider-credential-vault','master.key')).mode&0o777,0o600);
 assert(!fs.readFileSync(path.join(data,'audit.jsonl'),'utf8').includes(secrets[2]));
 await stop();await boot(false);const after=(await req(url,'GET',a)).data;assert.equal(after.geminiEligible,false);assert(!after.providers.some((r:any)=>r.type.startsWith('gemini')));assert.equal((await req(url,'POST',a,def('blocked',secrets[0]))).status,400);assert(after.providers.some((r:any)=>r.id===id1));
 await stop();process.env.LULU_DATA_DIR=data;process.env.LULU_GEMINI_ADULT_PROFESSIONAL_ENABLED='true';process.env.GEMINI_API_KEY='synthetic-legacy-unused';process.env.OPENAI_API_KEY='synthetic-legacy-unused';
 const {authManager}=await import('../server/auth.ts');const {getProviderRequest,redactManagedProviderSecrets,providerAccessEnabled,authorizeManagedProvider,normalizeProviderEndpoint,saveProvider}=await import('../server/providerConnectionRegistry.ts');
 function context(cookie:string){const c=authManager.inspectCookie(cookie,false);assert(c.authenticated&&c.userId&&c.role&&c.username&&c.tokenHash);return {userId:c.userId,role:c.role,username:c.username,sessionHash:c.tokenHash};}
 const actor=context(a),other=context(admin2),memberActor=context(member);
 const first={providerType:'gemini_api' as const,localServiceUrl:gemini,providerConnectionId:g1},second={...first,providerConnectionId:g2};
 const firstReq=getProviderRequest(first,gemini+'/v1beta/models',actor),secondReq=getProviderRequest(second,gemini+'/v1beta/models',actor);
 assert.equal(firstReq.headers['x-goog-api-key'],secrets[2]);assert.equal(secondReq.headers['x-goog-api-key'],secrets[1]);assert.equal(firstReq.policy.followRedirects,false);assert.equal(firstReq.policy.allowPrivate,false);assert(!firstReq.policy.allowlist);
 assert.throws(()=>getProviderRequest(first,gemini+'/v1beta/models',other));assert.throws(()=>getProviderRequest(first,gemini+'/v1beta/models',memberActor));assert.throws(()=>getProviderRequest(first,'https://example.invalid/v1beta/models',actor));assert.throws(()=>getProviderRequest(first,gemini+'/v1beta/other',actor));
 assert.equal(redactManagedProviderSecrets('one='+secrets[2]+' two='+secrets[1]),'one=[redacted] two=[redacted]');
 const lan={providerType:'ollama' as const,localServiceUrl:lan1,providerConnectionId:id1},lanReq=getProviderRequest(lan,lan1+'/api/tags',actor);assert.deepEqual(lanReq.headers,{});assert.equal(lanReq.policy.followRedirects,false);assert(!providerAccessEnabled({...lan,localServiceUrl:lan2},actor));assert.throws(()=>getProviderRequest(lan,lan2+'/api/tags',actor));assert.throws(()=>getProviderRequest(lan,lan1+'/api/pull',actor));
 // Controlled DNS resolution fixture: exact IP approval, changed DNS target and reserved-address denial, no network request.
 const dns=(await import('node:dns/promises')).default;const original=dns.lookup;let dnsAnswers=[{address:'10.20.30.40',family:4}];
 try{(dns as any).lookup=async()=>dnsAnswers;const local=normalizeProviderEndpoint('http://isolated-provider.test:11434');const approved=await authorizeManagedProvider(actor,'ollama',local,new URL(local).origin);assert.deepEqual(approved.addresses,['10.20.30.40']);const row={id:'provider-'+crypto.randomUUID(),type:'ollama' as const,endpoint:local,name:'DNS test',enabled:true,custom:true,managed:approved};saveProvider(row);const request=getProviderRequest({providerType:'ollama',localServiceUrl:local,providerConnectionId:row.id},local+'/api/tags',actor);assert.deepEqual(await request.policy.lookupFn!('isolated-provider.test'),['10.20.30.40']);dnsAnswers=[{address:'10.20.30.41',family:4}];await assert.rejects(()=>request.policy.lookupFn!('isolated-provider.test'),/DNS changed/);dnsAnswers=[{address:'127.0.0.1',family:4}];await assert.rejects(()=>request.policy.lookupFn!('isolated-provider.test'),/DNS changed/);await assert.rejects(()=>authorizeManagedProvider(actor,'ollama',local,new URL(local).origin));}finally{(dns as any).lookup=original;}
 console.log('PASS real authenticated provider HTTP: admin-only, isolated administrator registries, two named Gemini credentials, cap and eligibility, distinct Ollama endpoints/profile IDs, exact approved origin, rejected loopback and metadata, member selective exposure and revocation, actual legacy Ollama model metadata, encrypted private storage, exact credential header binding and DNS pin rejection, restart. Managed LAN upstream not available in this loopback-only sandbox; no paid inference.');
}finally{await stop();await new Promise<void>(r=>fixture.close(()=>r()));fs.rmSync(base,{recursive:true,force:true});}
