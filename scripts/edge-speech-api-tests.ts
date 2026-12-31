process.env.LULU_GEMINI_ADULT_PROFESSIONAL_ENABLED='true';
import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import crypto from 'node:crypto';import net from 'node:net';import http from 'node:http';import {spawn} from 'node:child_process';
import {edgeBase} from '../server/edgeSpeech.ts';
assert.throws(()=>edgeBase('https://evil.invalid:5050/'));assert.throws(()=>edgeBase('http://localhost:5050/'));assert.throws(()=>edgeBase('http://127.0.0.1/'));assert.throws(()=>edgeBase('http://127.0.0.1:5050/?x=y'));assert.throws(()=>edgeBase('http://127.0.0.1:5050/x'));assert.throws(()=>edgeBase('http://user:pass@127.0.0.1:5050/'));
const root=fs.mkdtempSync(path.join(os.tmpdir(),'lulu-edge-api-'));
const data=path.join(root,'data'),workspace=path.join(root,'workspace');fs.mkdirSync(workspace,{mode:0o700});
const voice='en-US-AvaNeural',bytes=Buffer.from([255,243,100,196,0,0,0,3,72,0]);
let dispatched=0,voiceMode="normal",speechMode="normal";
const upstream=http.createServer(async(req,res)=>{
 if(req.url==='/v1/voices'&&voiceMode==='redirect'){res.writeHead(302,{Location:'/forbidden'});res.end();return;}
 if(req.url==='/v1/voices'&&voiceMode==='oversize'){res.setHeader('Content-Type','application/json');res.end('x'.repeat(256001));return;}
 if(req.url==='/v1/voices'&&voiceMode==='empty'){res.setHeader('Content-Type','application/json');res.end('{"voices":[]}');return;}
 if(req.url==='/v1/voices'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({voices:[{name:voice,language:'en-US',gender:'Female'}]}));return;}
 assert.equal(req.url,'/v1/audio/speech');const chunks=[];for await(const chunk of req)chunks.push(chunk);
 assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()),{model:'tts-1',input:'Synthetic route test',voice,response_format:'mp3'});
 dispatched++;
 if(speechMode==='wrongtype'){res.setHeader('Content-Type','text/plain');res.end('not mp3');return;}
 if(speechMode==='oversize'){res.setHeader('Content-Type','audio/mpeg');res.end(Buffer.alloc(8000001));return;}
 res.setHeader('Content-Type','audio/mpeg');res.end(bytes);
});
await new Promise<void>(r=>upstream.listen(0,'127.0.0.1',r));const addr1=upstream.address();assert.ok(addr1&&typeof addr1!=='string');
const probe=net.createServer();await new Promise<void>(r=>probe.listen(0,'127.0.0.1',r));const addr=probe.address();assert.ok(addr&&typeof addr!=='string');const port=addr.port;await new Promise<void>(r=>probe.close(()=>r()));
const endpoint='http://127.0.0.1:'+port;const enrollmentToken=crypto.randomBytes(32).toString('hex');const password=crypto.randomBytes(24).toString('hex')+'!aA';
const app=spawn(process.execPath,['--import','tsx','server.ts'],{stdio:['ignore','pipe','pipe'],env:{PATH:process.env.PATH,HOME:root,NODE_ENV:'production',PORT:String(port),LULU_BIND_HOST:'127.0.0.1',LULU_BASE_PATH:'/',APP_URL:endpoint+'/',LULU_DATA_DIR:data,SANDBOX_ROOT:workspace,LULU_SETUP_TOKEN:enrollmentToken,MCP_SERVERS_JSON:'[]',GEMINI_API_KEY:'',GOOGLE_API_KEY:'',LULU_GOOGLE_OIDC_ENABLED:'0',LULU_LOCAL_PASSWORD_RECOVERY:'1',LULU_EDGE_TTS_URL:'http://127.0.0.1:'+addr1.port}});
const logs:string[]=[];app.stderr?.on('data',b=>logs.push(String(b)));
const call=(route:string,body?:unknown,cookie?:string,method=body===undefined?'GET':'POST')=>{
 const headers:Record<string,string>={};if(cookie){headers.Cookie=cookie;headers['X-Lulu-Account']='test-owner';}if(body!==undefined){headers['Content-Type']='application/json';headers['X-Requested-With']='LuluChat';headers.Origin=endpoint;}
 return fetch(endpoint+route,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
};
try{
 let ready=false;for(let i=0;i<100;i++){if(app.exitCode!==null)throw Error('App exited: '+logs.join(''));try{ready=(await call('/api/auth/status')).ok;}catch{}if(ready)break;await new Promise(r=>setTimeout(r,100));}assert.ok(ready);
 assert.equal((await call('/api/speech/edge/voices')).status,403);
 const setup=await call('/api/auth/setup',{username:'test-owner',password,confirmPassword:password,enrollmentToken});assert.equal(setup.status,201);const cookie=setup.headers.getSetCookie()[0].split(';')[0];
 assert.equal((await call('/api/speech/edge/unknown',{text:'Synthetic route test'})).status,401);
 assert.equal((await call('/api/speech/edge/unknown',{text:'Synthetic route test'},cookie)).status,404);
 voiceMode='redirect';assert.equal((await call('/api/speech/edge/voices',undefined,cookie)).status,503);
 voiceMode='oversize';assert.equal((await call('/api/speech/edge/voices',undefined,cookie)).status,503);voiceMode='normal';
 assert.deepEqual(await(await call('/api/speech/edge/voices',undefined,cookie)).json(),{voices:[{name:voice,language:'en-US',gender:'Female'}]});
 const create=await call('/api/profiles',{name:'Synthetic speech test',providerType:'ollama',model:'dummy-local-model',edgeTtsVoice:voice},cookie);assert.equal(create.status,201);const {profile}=await create.json() as any;assert.equal(profile.edgeTtsVoice,voice);
 const get=await(await call('/api/profiles',undefined,cookie)).json() as any;assert.equal(get.profiles.find((p:any)=>p.id===profile.id).edgeTtsVoice,voice);
 const result=await call('/api/speech/edge/'+profile.id,{text:'Synthetic route test'},cookie);assert.equal(result.status,200);assert.equal(result.headers.get('content-type'),'audio/mpeg');assert.deepEqual(Buffer.from(await result.arrayBuffer()),bytes);
 assert.equal((await call('/api/speech/edge/profile-gemini-live',{text:'Synthetic route test'},cookie)).status,400);
 assert.equal((await call('/api/speech/edge/'+profile.id,{text:'Synthetic route test',voice:'changed'},cookie)).status,400);
 assert.equal((await call('/api/speech/edge/'+profile.id,{text:'x'.repeat(8001)},cookie)).status,400);
 voiceMode='empty';assert.equal((await call('/api/speech/edge/'+profile.id,{text:'Synthetic route test'},cookie)).status,400);voiceMode='normal';
 speechMode='wrongtype';assert.equal((await call('/api/speech/edge/'+profile.id,{text:'Synthetic route test'},cookie)).status,400);
 speechMode='oversize';assert.equal((await call('/api/speech/edge/'+profile.id,{text:'Synthetic route test'},cookie)).status,400);speechMode='normal';
 const invalid=await call('/api/profiles/'+profile.id,{edgeTtsVoice:'http://evil.invalid'},cookie,'PUT');assert.equal(invalid.status,400);
 const off=await call('/api/profiles/'+profile.id,{edgeTtsVoice:''},cookie,'PUT');assert.equal(off.status,200);
 assert.equal((await call('/api/speech/edge/'+profile.id,{text:'Synthetic route test'},cookie)).status,400);assert.equal(dispatched,3);
 console.log('PASS authenticated actual API routing, profile persistence, loopback endpoint restriction, exact fixture payload/audio transfer, Gemini Live exclusion, disable, unknown profile/unauth/oversize/forged voice/redirect/content-type rejection. No live inference.');
}finally{if(app.exitCode===null)await new Promise<void>(r=>{app.once('exit',()=>r());app.kill('SIGTERM');});upstream.closeAllConnections();await new Promise<void>(r=>upstream.close(()=>r()));fs.rmSync(root,{recursive:true,force:true});}
