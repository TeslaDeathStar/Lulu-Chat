process.env.LULU_GEMINI_ADULT_PROFESSIONAL_ENABLED='true';
import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import crypto from 'node:crypto';import net from 'node:net';import http from 'node:http';import {spawn} from 'node:child_process';
import {whisperBase,validateWhisperWav} from '../server/whisperSpeech.ts';
assert.throws(()=>whisperBase('http://192.168.1.2:15051/'));assert.throws(()=>whisperBase('http://127.0.0.1:15051/load'));
function fixtureWav(){const w=Buffer.alloc(44+16000*2);w.write('RIFF',0);w.writeUInt32LE(w.length-8,4);w.write('WAVEfmt ',8);w.writeUInt32LE(16,16);w.writeUInt16LE(1,20);w.writeUInt16LE(1,22);w.writeUInt32LE(16000,24);w.writeUInt32LE(32000,28);w.writeUInt16LE(2,32);w.writeUInt16LE(16,34);w.write('data',36);w.writeUInt32LE(w.length-44,40);for(let i=44;i<w.length;i+=2)w.writeInt16LE(2000*Math.sin((i-44)*Math.PI/20),i);return w;}
const wav=fixtureWav();assert.deepEqual(validateWhisperWav(wav.toString('base64')),wav);assert.throws(()=>validateWhisperWav('invalid'));const quiet=Buffer.from(wav);quiet.fill(0,44);assert.throws(()=>validateWhisperWav(quiet.toString('base64')),/No audible/);
const root=fs.mkdtempSync(path.join(os.tmpdir(),'lulu-voice-api-'));const data=path.join(root,'data'),workspace=path.join(root,'workspace');fs.mkdirSync(workspace,{mode:0o700});
const voice='en-US-AvaNeural',audio=Buffer.from([255,243,100,196,0,0,0,3,72,0]);let sttCount=0,chatCount=0,ttsCount=0,available=true,empty=false;
const upstream=http.createServer(async(req,res)=>{
 if(req.url==='/health'){res.setHeader('Content-Type','application/json');res.statusCode=available?200:503;res.end(JSON.stringify({status:available?'ok':'loading model'}));return;}
 if(req.url==='/v1/voices'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({voices:[{name:voice,language:'en-US',gender:'Female'}]}));return;}
 const parts=[];for await(const chunk of req)parts.push(chunk);const body=Buffer.concat(parts);
 if(req.url==='/inference'){assert.match(req.headers['content-type']!,/multipart\/form-data/);assert.ok(body.includes(wav));assert.ok(body.includes(Buffer.from('name="language"\r\n\r\nauto')));sttCount++;res.setHeader('Content-Type','application/json');res.end(JSON.stringify({text:empty?'':('Synthetic voice turn '+sttCount)}));return;}
 if(req.url==='/v1/audio/speech'){ttsCount++;assert.deepEqual(JSON.parse(body.toString()),{model:'tts-1',input:'Synthetic reply '+ttsCount,voice,response_format:'mp3'});res.setHeader('Content-Type','audio/mpeg');res.end(audio);return;}
 assert.equal(req.url,'/api/chat');chatCount++;const request=JSON.parse(body.toString());assert.equal(request.model,'fixture-llama');assert.ok(request.messages.some((m:any)=>m.role==='user'&&m.content==='Synthetic voice turn '+chatCount));res.setHeader('Content-Type','application/x-ndjson');res.end(JSON.stringify({message:{role:'assistant',content:'Synthetic reply '+chatCount},done:true})+'\n');
});
await new Promise<void>(r=>upstream.listen(0,'127.0.0.1',r));const u=upstream.address();assert.ok(u&&typeof u!=='string');const provider='http://127.0.0.1:'+u.port;
const probe=net.createServer();await new Promise<void>(r=>probe.listen(0,'127.0.0.1',r));const addr=probe.address();assert.ok(addr&&typeof addr!=='string');const port=addr.port;await new Promise<void>(r=>probe.close(()=>r()));
const endpoint='http://127.0.0.1:'+port,token=crypto.randomBytes(32).toString('hex'),password=crypto.randomBytes(24).toString('hex')+'!aA';
const app=spawn(process.execPath,['--import','tsx','server.ts'],{stdio:['ignore','pipe','pipe'],env:{...process.env,NODE_ENV:'production',PORT:String(port),LULU_BIND_HOST:'127.0.0.1',LULU_BASE_PATH:'/',APP_URL:endpoint+'/',LULU_DATA_DIR:data,SANDBOX_ROOT:workspace,LULU_SETUP_TOKEN:token,MCP_SERVERS_JSON:'[]',GEMINI_API_KEY:'',GOOGLE_API_KEY:'',LULU_GOOGLE_OIDC_ENABLED:'0',LULU_LOCAL_PASSWORD_RECOVERY:'1',LULU_WHISPER_STT_URL:provider+'/',LULU_EDGE_TTS_URL:provider+'/'}});
const logs:string[]=[];app.stderr?.on('data',b=>logs.push(String(b)));
let cookie='';const call=(route:string,body?:unknown,method=body===undefined?'GET':'POST',account='voice-owner')=>{
 const headers:Record<string,string>={};if(cookie){headers.Cookie=cookie;headers['X-Lulu-Voice-Account']=account;}if(body!==undefined){headers['Content-Type']='application/json';headers['X-Requested-With']='LuluChat';headers.Origin=endpoint;}
 return fetch(endpoint+route,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
};
try{
 let ready=false;for(let i=0;i<100;i++){if(app.exitCode!==null)throw Error('App exited: '+logs.join(''));try{ready=(await call('/api/auth/status')).ok;}catch{}if(ready)break;await new Promise(r=>setTimeout(r,100));}assert.ok(ready);
 assert.equal((await call('/api/speech/whisper/status')).status,403);
 const setup=await call('/api/auth/setup',{username:'voice-owner',password,confirmPassword:password,enrollmentToken:token});assert.equal(setup.status,201);cookie=setup.headers.getSetCookie()[0].split(';')[0];
 assert.deepEqual(await(await call('/api/speech/whisper/status')).json(),{available:true});
 const id='profile-local-ollama';const update=await call('/api/profiles/'+id,{localServiceUrl:provider,model:'fixture-llama',edgeTtsVoice:voice,whisperSttEnabled:true},'PUT');assert.equal(update.status,200);
 assert.equal((await update.json() as any).profile.whisperSttEnabled,true);
 const audioWav=wav.toString('base64');
 assert.equal((await call('/api/speech/whisper/'+id,{audioWav:'bad'})).status,400);
 assert.equal((await call('/api/speech/whisper/profile-gemini-live',{audioWav})).status,400);
 assert.equal((await call('/api/speech/whisper/no-such-profile',{audioWav})).status,404);
 assert.notEqual((await call('/api/speech/whisper/'+id,{audioWav},'POST','wrong-account')).status,200);
 assert.equal(sttCount,0);
 const conv='conv-'+crypto.randomUUID(),history:any[]=[],messages:any[]=[];const before=Date.now(),createdAt=new Date().toISOString();
 const save=async()=>call('/api/conversations/'+conv,{id:conv,title:'Synthetic voice QA',profileId:id,createdAt,updatedAt:new Date().toISOString(),messages},'PUT');
 for(let i=1;i<=2;i++){
  const transcribed=await call('/api/speech/whisper/'+id,{audioWav});assert.equal(transcribed.status,200);const {text}=await transcribed.json() as any;assert.equal(text,'Synthetic voice turn '+i);
  history.push({role:'user',content:text});const stamp=new Date().toISOString();
  messages.push({id:'msg-'+crypto.randomUUID(),role:'user',content:text,status:'completed',createdAt:stamp},{id:'msg-'+crypto.randomUUID(),role:'assistant',content:'',status:'streaming',createdAt:new Date().toISOString()});
  assert.equal((await save()).status,200);
  const stream=await call('/api/chat/stream',{profileId:id,messages:history,shieldTier:'approve_for_me',webSearch:false});const streamBody=await stream.text();assert.equal(stream.status,200,streamBody);assert.ok(streamBody.includes('Synthetic reply '+i));
  messages[messages.length-1]={...messages[messages.length-1],status:'completed',content:'Synthetic reply '+i};
  assert.equal((await save()).status,200);
  const rows=(await(await call('/api/conversations')).json() as any).conversations;assert.equal(rows.length,1);assert.equal(rows[0].profileId,id);assert.equal(rows[0].messages.length,i*2);assert.equal(rows[0].messages[i*2-1].status,'completed');assert.equal(rows[0].messages[i*2-1].content,'Synthetic reply '+i);assert.equal(rows[0].messages[i*2-2].createdAt,stamp);assert.ok(Date.parse(stamp)>=before-1000);
  history.push({role:'assistant',content:'Synthetic reply '+i});
  const spoken=await call('/api/speech/edge/'+id,{text:'Synthetic reply '+i});assert.equal(spoken.status,200);assert.deepEqual(Buffer.from(await spoken.arrayBuffer()),audio);
 }
 assert.equal((await call('/api/conversations/'+conv,{id:conv,title:'wrong',profileId:id,createdAt,updatedAt:createdAt,messages},'PUT','other-account')).status,403);
 assert.equal((await call('/api/chat/stream',{profileId:id,messages:history,shieldTier:'approve_for_me',webSearch:false},'POST','other-account')).status,403);
 assert.equal(sttCount,2);assert.equal(chatCount,2);assert.equal(ttsCount,2);
 empty=true;assert.equal((await(await call('/api/speech/whisper/'+id,{audioWav})).json() as any).text,'');assert.equal(chatCount,2);empty=false;
 available=false;assert.deepEqual(await(await call('/api/speech/whisper/status')).json(),{available:false});assert.equal((await call('/api/speech/whisper/'+id,{audioWav})).status,400);available=true;
 assert.equal((await call('/api/profiles/'+id,{whisperSttEnabled:'yes'},'PUT')).status,400);
 assert.equal((await call('/api/profiles/'+id,{whisperSttEnabled:false},'PUT')).status,200);assert.equal((await call('/api/speech/whisper/'+id,{audioWav})).status,400);
 console.log('PASS actual mounted canonical Whisper API, bounded WAV, wrong-account/profile/native/disabled/empty/unavailable cases, two turns through SAME selected Ollama model, awaited owner-isolated conversation persistence and original timestamps, explicit Edge route, no duplicate messages. Loopback test providers only.');
}finally{if(app.exitCode===null)await new Promise<void>(r=>{app.once('exit',()=>r());app.kill('SIGTERM');});upstream.closeAllConnections();await new Promise<void>(r=>upstream.close(()=>r()));fs.rmSync(root,{recursive:true,force:true});}
