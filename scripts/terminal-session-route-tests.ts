process.env.LULU_GEMINI_ADULT_PROFESSIONAL_ENABLED='true';
import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import crypto from 'node:crypto';import http from 'node:http';import express from 'express';import {WebSocket} from 'ws';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'lulu-terminal-route-'));
const data=path.join(root,'data'),workspace=path.join(root,'workspace');
fs.mkdirSync(data,{mode:0o700});fs.mkdirSync(workspace,{mode:0o700});
process.env.LULU_DATA_DIR=data;process.env.SANDBOX_ROOT=workspace;process.env.LULU_SETUP_TOKEN=crypto.randomBytes(32).toString('hex');process.env.LULU_BASE_PATH='/';process.env.MCP_SERVERS_JSON='[]';
const {authManager,requireAuthMiddleware}=await import('../server/auth.ts');
const {store}=await import('../server/store.ts');const {handleChatStream}=await import('../server/chatStream.ts');const {attachLiveProxy}=await import('../server/liveProxy.ts');const {approvalBroker}=await import('../server/shield.ts');
const pw=crypto.randomBytes(24).toString('hex')+'!aA';const setup=await authManager.setupOneTime({username:'test-owner',password:pw,confirmPassword:pw});assert.ok(setup.token);
const cookie='lulu_session='+setup.token;
const ctx=authManager.inspectCookie(cookie,false);assert.ok(ctx.userId&&ctx.username&&ctx.tokenHash&&ctx.role);
const actor={userId:ctx.userId,username:ctx.username,sessionHash:ctx.tokenHash,role:ctx.role};
const provider=http.createServer(async(req,res)=>{
 let raw='';for await(const part of req)raw+=part;
 if(req.url==='/api/tags'){res.end(JSON.stringify({models:[]}));return;}
 const body=JSON.parse(raw);res.setHeader('Content-Type','application/x-ndjson');
 if(body.messages.some((x:any)=>x.role==='tool'))res.end(JSON.stringify({message:{role:'assistant',content:'Receipt recorded.'},done:true})+'\n');
 else res.end(JSON.stringify({message:{role:'assistant',tool_calls:[{function:{name:'terminal_session',arguments:JSON.parse(body.messages.at(-1).content)}}]},done:true})+'\n');
});
const listen=async(s:http.Server)=>{await new Promise<void>((r,j)=>{s.once('error',j);s.listen(0,'127.0.0.1',r);});const a=s.address();assert.ok(a&&typeof a!=='string');return 'http://127.0.0.1:'+a.port;};
const localServiceUrl=await listen(provider);process.env.LULU_PROVIDER_ORIGINS=localServiceUrl;
assert.ok(store.updateProfile('profile-local-ollama',{localServiceUrl,model:'fixture-terminal'},actor).profile);
const app=express();app.use(express.json());app.post('/api/chat/stream',requireAuthMiddleware,(req,res)=>void handleChatStream(req,res));
const server=http.createServer(app);
// Injectable provider is a test-only protocol fixture. Native WebSocket, auth,
// actual approval broker, history, and real isolated worker execute unchanged.
type Factory=NonNullable<Parameters<typeof attachLiveProxy>[2]>;
const fixture=(()=>({live:{connect:async(opts:any)=>{
 setImmediate(()=>opts.callbacks.onopen());
 return {sendRealtimeInput:(input:any)=>{setImmediate(()=>opts.callbacks.onmessage({toolCall:{functionCalls:[{id:crypto.randomUUID(),name:'terminal_session',args:JSON.parse(input.text)}]}}));},sendToolResponse:()=>{},close:()=>{}};
}}})) as unknown as Factory;
attachLiveProxy(server,'/ws/live',fixture);const base=await listen(server);process.env.LULU_PUBLIC_ORIGIN=base;
const headers={'Content-Type':'application/json',Cookie:cookie,'X-Requested-With':'LuluChat'};
const approve=(item:any,decision:'approve'|'deny')=>{assert.equal(item.securityTier,3);const pending=approvalBroker.listPending(actor).find(x=>x.approvalId===item.approvalId);assert.ok(pending);assert.deepEqual(pending.args,item.args);assert.equal(approvalBroker.decide(item.approvalId,decision,actor).ok,true);};
async function text(args:any,wantApproval:boolean,decision:'approve'|'deny'='approve'){
 const id=crypto.randomUUID();const r=await fetch(base+'/api/chat/stream',{method:'POST',headers,body:JSON.stringify({profileId:'profile-local-ollama',conversationId:'conv-'+id,userMessageId:'u-'+id,assistantMessageId:'a-'+id,messages:[{role:'user',content:JSON.stringify(args)}],shieldTier:'approve_for_me'})});
 assert.equal(r.status,200);const reader=r.body!.getReader();let buf='',approvals=0,receipt:any;for(;;){const part=await reader.read();if(part.done)break;buf+=Buffer.from(part.value).toString();let i;while((i=buf.indexOf('\n\n'))>=0){const frame=buf.slice(0,i);buf=buf.slice(i+2);const event=frame.match(/^event: (.+)$/m)?.[1];const msg=frame.match(/^data: (.+)$/m)?.[1];if(!msg)continue;const item=JSON.parse(msg);if(event==='approval_required'){approvals++;approve(item,decision);}if(event==='tool_call_end'&&item.tool_name==='terminal_session')receipt=item;}}
 assert.equal(approvals,Number(wantApproval));assert.ok(receipt,'missing actual text receipt');return receipt;
}
async function live(args:any,wantApproval:boolean,decision:'approve'|'deny'='approve'){
 return await new Promise<any>((resolve,reject)=>{const ws=new WebSocket(base.replace('http','ws')+'/ws/live?profileId=profile-gemini-live&shieldTier=approve_for_me&conversationId=conv-'+crypto.randomUUID(),{headers:{Cookie:cookie,Origin:base}});let approvals=0;const timer=setTimeout(()=>{ws.terminate();reject(Error('Live timeout'));},10000);
 ws.on('error',reject);ws.on('message',raw=>{try{const d=JSON.parse(String(raw));if(d.type==='connected')ws.send(JSON.stringify({type:'text',text:JSON.stringify(args),messageId:'live-'+crypto.randomUUID()}));if(d.type==='approval_required'){approvals++;approve(d.item,decision);}if(d.type==='tool_call_end'&&d.item.tool_name==='terminal_session'){assert.equal(approvals,Number(wantApproval));clearTimeout(timer);ws.close();resolve(d.item);}if(d.type==='error'){throw Error(JSON.stringify(d));}}catch(e){clearTimeout(timer);ws.terminate();reject(e);}});});
}
let id='';
try{
 const denied=await fetch(base+'/api/chat/stream',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});assert.equal(denied.status,401);
 const opened=await text({action:'open'},true);assert.equal(opened.status,'completed');id=opened.output.sessionId;assert.equal(opened.output.tty,true);
 const list=await text({action:'list'},false);assert.equal(list.securityTier,1);assert.ok(list.output.sessions.some((s:any)=>s.sessionId===id));
 const no=await text({action:'write',sessionId:id,input:'touch /workspace/denied'},true,'deny');assert.equal(no.status,'denied');assert.equal(fs.existsSync(path.join(workspace,'denied')),false);
 const written=await live({action:'write',sessionId:id,input:'printf "persisted" > /workspace/proof'},true);assert.equal(written.status,'completed');
 const read=await live({action:'read',sessionId:id},false);assert.equal(read.securityTier,1);
 assert.equal(fs.readFileSync(path.join(workspace,'proof'),'utf8'),'persisted');
 const listLive=await live({action:'list'},false);assert.equal(listLive.securityTier,1);
 const deniedResize=await text({action:'resize',sessionId:id,rows:41,cols:99},true,'deny');assert.equal(deniedResize.status,'denied');
 const beforeResize=await text({action:'read',sessionId:id},false);assert.notEqual(beforeResize.output.rows,41);
 const resize=await text({action:'resize',sessionId:id,rows:41,cols:99},true);assert.equal(resize.status,'completed');assert.equal(resize.output.rows,41);assert.equal(resize.output.cols,99);
 const interrupted=await live({action:'interrupt',sessionId:id},true);assert.equal(interrupted.status,'completed');assert.equal(interrupted.output.interruptDelivered,true);
 const done=await live({action:'close',sessionId:id},true);assert.equal(done.status,'completed');
 console.log('PASS authentic text SSE and native Live WebSocket callback routes, same shell session, actual approval broker exact arguments, safe read/list Tier1, denied write cannot touch workspace, approved Live write, Tier3 close. Upstream transport uses local test fixtures, no external provider.');
}finally{server.closeAllConnections();provider.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await new Promise<void>(r=>provider.close(()=>r()));fs.rmSync(root,{recursive:true,force:true});}
