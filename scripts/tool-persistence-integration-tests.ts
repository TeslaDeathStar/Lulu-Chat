import assert from 'node:assert/strict';
import {test,after} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import WebSocket from 'ws';
import type {LiveServerMessage} from '@google/genai';
import type {getLiveAiClient,getAiClient} from '../server/geminiClient.ts';
import {ToolWorkRecovery,MAX_TOOL_ATTEMPTS,MAX_REPAIRABLE_FAILURES,mayAttemptAlternative,RECOVERY_FOLLOWUP,type FailureContext} from '../server/toolRecovery.ts';
import {terminalWorkflowInstruction} from '../server/terminalWorkflow.ts';
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'lulu-tool-persistence-test-'));
fs.chmodSync(temp,0o700);
process.env.LULU_DATA_DIR=temp;
process.env.SANDBOX_ROOT=path.join(temp,'sandbox');
process.env.NET_CHECK_ALLOWLIST='';
process.env.SSH_TARGET_ALLOWLIST='';
process.env.OPENAI_API_KEY='';
process.env.GEMINI_API_KEY='';
process.env.LULU_GEMINI_ADULT_PROFESSIONAL_ENABLED='true';
fs.mkdirSync(process.env.SANDBOX_ROOT);
const marker='ACTUAL_ISOLATED_FILE_RECEIPT';
fs.writeFileSync(path.join(process.env.SANDBOX_ROOT,'readable.txt'),marker);
const {authManager,requireAuthMiddleware,verifyCsrfMiddleware}=await import('../server/auth.ts');
const {store}=await import('../server/store.ts');
const {handleChatStream}=await import('../server/chatStream.ts');
const {attachLiveProxy}=await import('../server/liveProxy.ts');
const {builtinToolsManager}=await import('../server/builtinTools.ts');
const password=crypto.randomBytes(24).toString('hex')+'Aa!7';
const enrollment=await authManager.setupOneTime({username:'qa-persistence-owner',password,confirmPassword:password});
assert.ok(enrollment.ok&&enrollment.token,enrollment.error);
const a=authManager.inspectCookie('lulu_session='+enrollment.token,false);const actor={userId:a.userId!,username:a.username!,role:a.role!,sessionHash:a.tokenHash!};

const base:FailureContext={stage:'execution',toolName:'fs_read',builtin:true,riskLevel:'read_only',securityTier:1,args:{path:'missing.txt'},error:'ENOENT'};
test('classification allows only undispatched repairs and observational execution failures',()=>{
  assert.equal(mayAttemptAlternative(base),true);
  for(const stage of ['denied','pending','cancelled'] as const)assert.equal(mayAttemptAlternative({...base,stage}),false);
  assert.equal(mayAttemptAlternative({...base,stage:'missing',riskLevel:'mutating'}),true);
  assert.equal(mayAttemptAlternative({...base,stage:'invalid_arguments',riskLevel:'external'}),true);
  assert.equal(mayAttemptAlternative({...base,riskLevel:'mutating',securityTier:2}),false);
  assert.equal(mayAttemptAlternative({...base,riskLevel:'read_only',securityTier:3}),false);
  assert.equal(mayAttemptAlternative({...base,toolName:'net_check',riskLevel:'external',securityTier:2,error:'ECONNREFUSED'}),true);
  assert.equal(mayAttemptAlternative({...base,toolName:'http_request',riskLevel:'external',securityTier:3,args:{method:'POST'}}),false);
  assert.equal(mayAttemptAlternative({...base,toolName:'http_request',riskLevel:'external',securityTier:2,args:{method:'HEAD'}}),true);
  assert.equal(mayAttemptAlternative({...base,error:'Network allowlist is empty'}),false);
  assert.equal(mayAttemptAlternative({...base,builtin:false,error:'MCP tool reported an unsuccessful result.',output:{structuredContent:{state:'approval_pending'}}}),false);
  assert.equal(mayAttemptAlternative({...base,builtin:false,error:'MCP tool reported an unsuccessful result.',output:{content:[{type:'text',text:'403 Forbidden'}]}}),false);
});
test('recovery guard rejects identical failed calls regardless of key ordering and caps failures',()=>{
  const r=new ToolWorkRecovery();
  const a=r.start('read',{a:1,b:{c:2,d:3}});
  assert.ok(a.allowed);
  assert.equal(r.noteFailure(a.key,true),true);
  const dup=r.start('read',{b:{d:3,c:2},a:1});
  assert.ok(!dup.allowed);
  assert.equal(dup.retryable,true);
  assert.equal(r.shouldRequestAlternative(),true);
  assert.equal(r.shouldRequestAlternative(),false);
  for(let i=2;i<MAX_REPAIRABLE_FAILURES;i++){
    const next=r.start('read',{a:i});assert.ok(next.allowed);
    assert.equal(r.noteFailure(next.key,true),i<MAX_REPAIRABLE_FAILURES-1);
  }
  assert.equal(r.start('another',{}).allowed,false);
});
test('whole-turn attempt cap and independent fresh turn preserve denial boundary',()=>{
  const r=new ToolWorkRecovery();
  for(let i=0;i<MAX_TOOL_ATTEMPTS;i++){assert.ok(r.start('read',{i}).allowed);r.success();}
  assert.equal(r.start('read',{i:MAX_TOOL_ATTEMPTS}).allowed,false);
  const fresh=new ToolWorkRecovery();assert.ok(fresh.start('read',{}).allowed);fresh.halt();
  assert.equal(fresh.shouldRequestAlternative(),false);
  assert.equal(fresh.start('alternate',{}).allowed,false);
});
test('workflow instructions do not alter saved profile text or add tools',()=>{
  const original='Unrelated companion profile wording.';
  assert.equal(terminalWorkflowInstruction(original,[]),original);
  const tools=builtinToolsManager.getTools();
  const prompt=terminalWorkflowInstruction(original,tools);
  assert.ok(prompt.startsWith(original));assert.match(prompt,/recoverable error is not a reason to stop/i);
  assert.match(prompt,/never try a different tool to evade an owner denial/i);
});

type Provider='ollama'|'openai_compatible';
type ModelStep={name:string,args:Record<string,unknown>}|{text:string};
type SseEvent={event:string,data:Record<string,unknown>};
const servers:http.Server[]=[];
async function listen(server:http.Server):Promise<string>{
  servers.push(server);
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const addr=server.address();assert.ok(addr&&typeof addr==='object');
  return 'http://127.0.0.1:'+addr.port;
}
const app=express();
app.use(express.json());
app.post('/api/chat/stream',verifyCsrfMiddleware,requireAuthMiddleware,(req,res)=>{void handleChatStream(req,res);});
const appUrl=await listen(http.createServer(app));
function parseSse(body:string):SseEvent[]{
  return body.split('\n\n').filter(Boolean).map(chunk=>{
    const lines=chunk.split('\n');return {event:lines[0].slice(7),data:JSON.parse(lines[1].slice(6))};
  });
}
async function runProvider(provider:Provider,steps:ModelStep[]):Promise<{requests:Record<string,unknown>[],events:SseEvent[]}>{
  const requests:Record<string,unknown>[]=[];
  const model=express();model.use(express.json());
  model.post(provider==='ollama'?'/api/chat':'/v1/chat/completions',(req,res)=>{
    requests.push(req.body as Record<string,unknown>);
    const step=steps[requests.length-1];
    if(!step){res.status(500).json({error:'Unexpected extra provider request'});return;}
    const call='name' in step?{id:'fixture-call-'+requests.length,type:'function',function:{name:step.name,arguments:provider==='ollama'?step.args:JSON.stringify(step.args)}}:undefined;
    if(provider==='ollama'){
      res.setHeader('Content-Type','application/x-ndjson');
      res.end(JSON.stringify({message:call?{role:'assistant',tool_calls:[call]}:{role:'assistant',content:'text' in step?step.text:''},done:true})+'\n');
    }else{
      res.setHeader('Content-Type','text/event-stream');
      const delta=call?{tool_calls:[{index:0,...call}]}:{content:'text' in step?step.text:''};
      res.end('data: '+JSON.stringify({choices:[{delta}]})+'\n\ndata: [DONE]\n\n');
    }
  });
  const service=await listen(http.createServer(model));
  process.env.LULU_PROVIDER_ORIGINS=new URL(service).origin;
  const result=store.createProfile({name:'isolated '+provider+' '+crypto.randomUUID(),providerType:provider,model:'fixture-local',localServiceUrl:service,systemPrompt:'QA synthetic model loopback'},actor);
  assert.ok(result.profile,result.error);
  const resp=await fetch(appUrl+'/api/chat/stream',{method:'POST',headers:{'content-type':'application/json','x-requested-with':'LuluChat',cookie:'lulu_session='+enrollment.token},body:JSON.stringify({profileId:result.profile.id,messages:[{role:'user',content:'Read the requested local fixture and verify it.'}],shieldTier:'full_access',webSearch:false})});
  assert.equal(resp.status,200);return {requests,events:parseSse(await resp.text())};
}
function toolEnds(events:SseEvent[]){return events.filter(e=>e.event==='tool_call_end').map(e=>e.data.status);}
const wrong={name:'fs_read',args:{path:'missing.txt'}},right={name:'fs_read',args:{path:'readable.txt'}};
test('real authenticated Ollama stream continues after failure and one premature model stop, with actual filesystem receipt',async()=>{
  const r=await runProvider('ollama',[wrong,{text:'I give up.'},right,{text:'claimed final'}]);
  assert.equal(r.requests.length,4);
  assert.deepEqual(toolEnds(r.events),['failed','completed']);
  const msgs=r.requests[1].messages as Array<{role:string,content?:string}>; const failed=msgs.filter(m=>m.role==='tool').at(-1); assert.ok(failed?.content);assert.equal(JSON.parse(failed.content).recoverable,true);
  assert.ok(JSON.stringify(r.requests[2]).includes(RECOVERY_FOLLOWUP.slice(0,75)));
  assert.ok(JSON.stringify(r.requests[3]).includes(marker));
  assert.equal(r.events.filter(e=>e.event==='done').length,1);
  assert.equal(r.events.at(-1)?.data.finishReason,'stop');
  assert.equal(r.events.some(e=>e.event==='token'&&String(e.data.text).includes('claimed final')),false);
});
test('real authenticated OpenAI-compatible stream sends failed result back and executes corrected invocation',async()=>{
  const r=await runProvider('openai_compatible',[wrong,right,{text:'claimed final'}]);
  assert.equal(r.requests.length,3);
  assert.deepEqual(toolEnds(r.events),['failed','completed']);
  assert.ok(JSON.stringify(r.requests[2]).includes(marker));
  const msgs=r.requests[1].messages as Array<{role:string,content?:string}>;
  const failed=msgs.filter(m=>m.role==='tool').at(-1);
  assert.ok(failed?.content);assert.equal(JSON.parse(failed.content).recoverable,true);
});
test('duplicate failed call is not dispatched; alternate may execute',async()=>{
  const r=await runProvider('ollama',[wrong,wrong,right,{text:'finished'}]);
  assert.deepEqual(toolEnds(r.events),['failed','failed','completed']);
  assert.equal(r.events.filter(e=>e.event==='tool_call_start').length,2);
  assert.match(String(r.events.filter(e=>e.event==='tool_call_end')[1].data.error),/identical failed invocation/);
});
test('actual network allowlist denial stops without dispatch or alternate despite full_access',async()=>{
  const r=await runProvider('ollama',[{name:'net_check',args:{mode:'tcp',host:'192.0.2.17',port:22}},right]);
  assert.equal(r.requests.length,1);
  assert.deepEqual(toolEnds(r.events),['denied']);
  assert.equal(r.events.filter(e=>e.event==='tool_call_start').length,0);
  assert.equal(r.events.at(-1)?.data.finishReason,'tool_not_completed');
});
test('failed mutating tool is not replayed and no alternate write is launched',async()=>{
  const r=await runProvider('openai_compatible',[{name:'fs_edit',args:{path:'readable.txt',oldText:'not present',newText:'must never write'}},right]);
  assert.equal(r.requests.length,1);
  assert.deepEqual(toolEnds(r.events),['failed']);
  assert.equal(fs.readFileSync(path.join(process.env.SANDBOX_ROOT!,'readable.txt'),'utf8'),marker);
  assert.equal(r.events.at(-1)?.data.finishReason,'tool_not_completed');
});
test('malformed network arguments may be corrected but corrected unauthorized target still stops before dispatch',async()=>{
  const r=await runProvider('openai_compatible',[{name:'net_check',args:{mode:'tcp',host:'192.0.2.17',port:0}},{name:'net_check',args:{mode:'tcp',host:'192.0.2.17',port:22}},right]);
  assert.equal(r.requests.length,2);
  assert.deepEqual(toolEnds(r.events),['failed','denied']);
  assert.equal(r.events.filter(e=>e.event==='tool_call_start').length,0);
});


// Actual authenticated Gemini text handler; only the metered model transport is replaced.
test('authenticated Gemini text handler repairs failure, honors web-search flag and obtains real result',async()=>{
  const profile=store.createProfile({name:'isolated Gemini text '+crypto.randomUUID(),providerType:'gemini_api',model:'fixture-gemini',localServiceUrl:'',systemPrompt:'QA isolated'},actor);
  assert.ok(profile.profile,profile.error);
  const requests:Array<Record<string,unknown>>=[];
  const fake={interactions:{create:async function(payload:Record<string,unknown>){
    requests.push(structuredClone(payload));
    const seq=requests.length;
    assert.ok(seq<=4,'unexpected Gemini provider continuation');
    const step=seq===1?{type:'function_call',id:'gemini-wrong',name:'fs_read',arguments:{path:'missing.txt'}}
      :seq===2?{type:'model_output',content:[{type:'text',text:'I give up.'}]}
      :seq===3?{type:'function_call',id:'gemini-correct',name:'fs_read',arguments:{path:'readable.txt'}}
      :{type:'model_output',content:[{type:'text',text:'fabricated claim'}]};
    return (async function*(){yield {event_type:'interaction.completed',interaction:{id:'fixture-'+seq,steps:[step]}};})();
  }}};
  const gem=express();gem.use(express.json());
  gem.post('/api/chat/stream',verifyCsrfMiddleware,requireAuthMiddleware,(req,res)=>{void handleChatStream(req,res,()=>fake as unknown as ReturnType<typeof getAiClient>);});
  const url=await listen(http.createServer(gem));
  const response=await fetch(url+'/api/chat/stream',{method:'POST',headers:{'content-type':'application/json','x-requested-with':'LuluChat',cookie:'lulu_session='+enrollment.token},body:JSON.stringify({profileId:profile.profile.id,messages:[{role:'user',content:'Read the local fixture.'}],shieldTier:'full_access',webSearch:false})});
  const events=parseSse(await response.text());
  assert.equal(requests.length,4);
  assert.deepEqual(toolEnds(events),['failed','completed']);
  assert.ok(JSON.stringify(requests[2]).includes(RECOVERY_FOLLOWUP.slice(0,75)));
  assert.ok(JSON.stringify(requests[3]).includes(marker));
  for(const request of requests){
    assert.ok(!(request.tools as Array<{type:string}>).some(t=>t.type==='google_search'));
  }
  assert.equal(events.some(e=>e.event==='token'&&String(e.data.text).includes('fabricated claim')),false);
});

// Real authenticated WebSocket route with only the upstream model replaced by a test double.
// The app's native Live callback, dispatch, guard, audit and websocket timeline all execute.
type LiveFixtureCallbacks={onopen:()=>void;onmessage:(message:LiveServerMessage)=>void};
async function runLive(recover:boolean):Promise<{frames:Record<string,unknown>[],responses:Array<Record<string,unknown>>,nudges:number}>{
  const profile=store.createProfile({name:'isolated Live '+crypto.randomUUID(),providerType:'gemini_live',model:'fixture-live',voiceName:'fixture',localServiceUrl:'',systemPrompt:'QA mock provider only'},actor);
  assert.ok(profile.profile,profile.error);
  let callbacks:LiveFixtureCallbacks;
  const responses:Array<Record<string,unknown>>=[];
  let nudges=0;
  const notify=(message:unknown)=>queueMicrotask(()=>callbacks.onmessage(message as LiveServerMessage));
  const call=(id:string,name:string,args:Record<string,unknown>)=>notify({toolCall:{functionCalls:[{id,name,args}]}});
  const fake={live:{connect:async(opts:{callbacks:LiveFixtureCallbacks})=>{
    callbacks=opts.callbacks;queueMicrotask(()=>callbacks.onopen());
    return {
      close:()=>{},
      sendRealtimeInput:(input:{text?:string})=>{
        if(input.text===RECOVERY_FOLLOWUP){nudges++;call('live-correct','fs_read',{path:'readable.txt'});}
        else if(recover)call('live-first','fs_read',{path:'missing.txt'});
        else call('live-denied','net_check',{mode:'tcp',host:'192.0.2.17',port:22});
      },
      sendToolResponse:(value:{functionResponses:Array<Record<string,unknown>>})=>{
        responses.push(...value.functionResponses);
        if(responses.length===1&&!recover)call('live-unauthorized-alternate','fs_read',{path:'readable.txt'});
        else if(responses.length===1)notify({serverContent:{turnComplete:true}});
        else notify({serverContent:{outputTranscription:{text:'fabricated success'},turnComplete:true}});
      },
    };
  }}};
  const server=http.createServer();
  attachLiveProxy(server,'/ws/live',()=>fake as unknown as ReturnType<typeof getLiveAiClient>);
  const url=await listen(server);
  return await new Promise((resolve,reject)=>{
    process.env.LULU_PUBLIC_ORIGIN=url;
    const ws=new WebSocket(url.replace('http:','ws:')+'/ws/live?profileId='+profile.profile!.id+'&shieldTier=full_access',{headers:{cookie:'lulu_session='+enrollment.token,Origin:url}});
    const frames:Array<Record<string,unknown>>=[];
    const timeout=setTimeout(()=>{ws.terminate();reject(Error('Live fixture timed out'));},6000);
    ws.on('error',err=>{clearTimeout(timeout);reject(err);});
    ws.on('message',raw=>{
      const frame=JSON.parse(raw.toString()) as Record<string,unknown>;frames.push(frame);
      if(frame.type==='connected')ws.send(JSON.stringify({type:'text',text:'Read the local fixture.'}));
      if(frame.type==='error'){clearTimeout(timeout);ws.close();reject(Error(String(frame.message)));return;}
      if(frame.type==='turn_complete'){clearTimeout(timeout);ws.close();resolve({frames,responses,nudges});}
    });
  });
}
test('authenticated native Live websocket continues despite upstream turnComplete after recoverable failure',async()=>{
  const r=await runLive(true);
  assert.equal(r.nudges,1);assert.equal(r.responses.length,2);
  assert.equal((r.responses[0].response as Record<string,unknown>).recoverable,true);
  assert.ok(JSON.stringify(r.responses[1]).includes(marker));
  assert.deepEqual(r.frames.filter(f=>f.type==='tool_call_end').map(f=>(f.item as Record<string,unknown>).status),['failed','completed']);
  assert.equal(r.frames.filter(f=>f.type==='turn_complete').length,1);
  assert.equal(r.frames.some(f=>f.type==='output_transcript'&&String(f.text).includes('fabricated success')),false);
});
test('authenticated native Live websocket never dispatches an alternate tool after policy denial',async()=>{
  const r=await runLive(false);
  assert.equal(r.nudges,0);assert.equal(r.responses.length,2);
  assert.equal(r.frames.filter(f=>f.type==='tool_call_start').length,0);
  assert.deepEqual(r.frames.filter(f=>f.type==='tool_call_end').map(f=>(f.item as Record<string,unknown>).status),['denied','denied']);
});

after(async()=>{for(const s of servers){s.closeAllConnections();await new Promise<void>(r=>s.close(()=>r()));}fs.rmSync(temp,{recursive:true,force:true});});
