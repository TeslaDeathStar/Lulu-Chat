import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import crypto from 'node:crypto';
import http from 'node:http';import {spawn} from 'node:child_process';import {WebSocket} from 'ws';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'lulu-main-pty-entrypoint-'));
const data=path.join(root,'data'),workspace=path.join(root,'workspace');
fs.mkdirSync(data,{mode:0o700});fs.mkdirSync(workspace,{mode:0o700});
const listen=async(s:http.Server)=>{await new Promise<void>((r,j)=>{s.once('error',j);s.listen(0,'127.0.0.1',r);});const a=s.address();assert.ok(a&&typeof a!=='string');return a.port;};
const provider=http.createServer(async(req,res)=>{let raw='';for await(const part of req)raw+=part;
 if(req.url==='/api/tags'){res.end(JSON.stringify({models:[]}));return;}
 const body=JSON.parse(raw);res.setHeader('Content-Type','application/x-ndjson');
 if(body.messages.some((x:any)=>x.role==='tool'))res.end(JSON.stringify({message:{role:'assistant',content:'Receipt recorded.'},done:true})+'\n');
 else {assert.ok(body.messages.some((x:any)=>x.role==='system'&&String(x.content).includes('real interactive PTY')));res.end(JSON.stringify({message:{role:'assistant',tool_calls:[{function:{name:'terminal_session',arguments:JSON.parse(body.messages.at(-1).content)}}]},done:true})+'\n');}
});
const providerPort=await listen(provider);
const probe=http.createServer();const port=await listen(probe);await new Promise<void>(r=>probe.close(()=>r()));
const base='http://127.0.0.1:'+port;
const bootstrapToken=crypto.randomBytes(32).toString('hex');
const child=spawn(process.execPath,['--import','tsx','server.ts'],{cwd:process.cwd(),env:{PATH:process.env.PATH,HOME:root,NODE_ENV:'production',PORT:String(port),LULU_DATA_DIR:data,SANDBOX_ROOT:workspace,LULU_WORKER_ROOTFS:process.env.LULU_WORKER_ROOTFS,MCP_SERVERS_JSON:'[]',LULU_BOOTSTRAP_TOKEN:bootstrapToken,LULU_PUBLIC_ORIGIN:base,LULU_PROVIDER_ORIGINS:'http://127.0.0.1:'+providerPort},stdio:['ignore','pipe','pipe']});
let log='';for(const stream of [child.stdout,child.stderr])stream?.on('data',b=>{log=(log+String(b)).slice(-12000)});
const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const req=(url:string,method='GET',body?:unknown,cookie?:string)=>fetch(base+url,{method,headers:{'Content-Type':'application/json','X-Requested-With':'LuluChat',...(cookie?{Cookie:cookie}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
const cookieOf=(r:Response)=>{const c=r.headers.getSetCookie().find(x=>x.startsWith('lulu_session='));assert.ok(c);return c.split(';')[0];};
let ownerCookie='',otherCookie='',id='';
async function chat(args:Record<string,unknown>,approval:boolean,decision:'approve'|'deny'='approve'){
 const r=await req('/api/chat/stream','POST',{profileId:'profile-local-ollama',messages:[{role:'user',content:JSON.stringify(args)}],shieldTier:'full_access'},ownerCookie);
 assert.equal(r.status,200);const reader=r.body!.getReader();let buf='',approvals=0,receipt:any;
 for(;;){const part=await reader.read();if(part.done)break;buf+=Buffer.from(part.value).toString();let k;while((k=buf.indexOf('\n\n'))>=0){const frame=buf.slice(0,k);buf=buf.slice(k+2);const event=frame.match(/^event: (.+)$/m)?.[1],msg=frame.match(/^data: (.+)$/m)?.[1];if(!msg)continue;const item=JSON.parse(msg);
  if(event==='approval_required'){approvals++;assert.equal(item.securityTier,3);assert.deepEqual(item.args,args);
   const pending=await (await req('/api/tools','GET',undefined,ownerCookie)).json() as any;
   assert.deepEqual(pending.pendingApprovals.find((x:any)=>x.approvalId===item.approvalId)?.args,args);
   const cross=await req('/api/tools/approve','POST',{approvalId:item.approvalId,decision:'approve'},otherCookie);assert.equal(cross.status,403);
   const accepted=await req('/api/tools/approve','POST',{approvalId:item.approvalId,decision},ownerCookie);assert.equal(accepted.status,200);
  }
  if(event==='tool_call_end'&&item.tool_name==='terminal_session')receipt=item;
 }}
 assert.equal(approvals,Number(approval));assert.ok(receipt,'native terminal receipt absent');return receipt;
}
try{
 let ready=false;for(let i=0;i<90;i++){if(child.exitCode!==null)throw Error('Main process exited: '+log);try{const r=await req('/api/auth/status');if(r.ok){ready=true;break;}}catch{}await wait(100);}
 assert.ok(ready,'real main server not healthy');const page=await req('/');assert.equal(page.status,200);const html=await page.text();const asset=html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];assert.ok(asset);assert.equal((await req(asset)).status,200);
 assert.ok([401,403].includes((await req('/api/chat/stream','POST',{})).status));
 await new Promise<void>((resolve,reject)=>{const w=new WebSocket(base.replace('http','ws')+'/ws/live?profileId=missing',{headers:{Origin:base}});const t=setTimeout(()=>{w.terminate();reject(Error('WS auth timeout'));},3000);
  w.on('unexpected-response',(_r,res)=>{clearTimeout(t);assert.ok([401,403].includes(res.statusCode??0));res.resume();w.terminate();resolve();});w.on('error',()=>{});w.on('open',()=>{clearTimeout(t);w.terminate();reject(Error('Unauthenticated websocket upgraded'));});});
 const pw=crypto.randomBytes(24).toString('hex')+'!aA';const setup=await req('/api/auth/setup','POST',{username:'fixture-owner',password:pw,confirmPassword:pw,bootstrapToken});assert.equal(setup.status,201);ownerCookie=cookieOf(setup);assert.equal((await req('/api/chat/stream','POST',{})).status,401);
 const login=await req('/api/auth/login','POST',{username:'fixture-owner',password:pw});assert.equal(login.status,200);otherCookie=cookieOf(login);
 const updated=await req('/api/profiles/profile-local-ollama','PUT',{localServiceUrl:'http://127.0.0.1:'+providerPort,model:'fixture-terminal'},ownerCookie);assert.equal(updated.status,200);
 const catalog=await (await req('/api/tools','GET',undefined,ownerCookie)).json() as any;assert.ok(JSON.stringify(catalog).includes('terminal_session'));
 const opened=await chat({action:'open'},true);assert.equal(opened.status,'completed');assert.equal(opened.output.tty,true);id=opened.output.sessionId;
 const denied=await chat({action:'write',sessionId:id,input:'touch /workspace/denied'},true,'deny');assert.equal(denied.status,'denied');assert.equal(fs.existsSync(path.join(workspace,'denied')),false);
 const write=await chat({action:'write',sessionId:id,input:'printf proof > /workspace/proof'},true);assert.equal(write.status,'completed');assert.equal(fs.readFileSync(path.join(workspace,'proof'),'utf8'),'proof');
 const resize=await chat({action:'resize',sessionId:id,rows:42,cols:101},true);assert.equal(resize.output.rows,42);assert.equal(resize.output.cols,101);
 const read=await chat({action:'read',sessionId:id},false);assert.equal(read.securityTier,1);
 const closed=await chat({action:'close',sessionId:id},true);assert.equal(closed.status,'completed');
 await new Promise<void>((resolve,reject)=>{const w=new WebSocket(base.replace('http','ws')+'/ws/live?profileId=missing',{headers:{Cookie:ownerCookie,Origin:base}});const t=setTimeout(()=>{w.terminate();reject(Error('WS authenticated route timeout'));},4000);let upgraded=false;
  w.on('open',()=>{upgraded=true;});w.on('message',raw=>{const d=JSON.parse(String(raw));if(d.type==='error')assert.ok(upgraded);});w.on('close',()=>{clearTimeout(t);assert.ok(upgraded,'authenticated socket not upgraded');resolve();});w.on('error',reject);});
 console.log('PASS exact main server.ts production entrypoint: root static JS, HTTP setup-gate 401/403 then signed-out 401, Live upgrade unauth 401/403, actual local setup/login + isolated session cookies, admin pending approval exact args, cross-session approve 403, approved real PTY open/write/resize/read/close, denied write no file, authenticated WS reaches native handler with missing profile (no provider call).');
}finally{child.kill('SIGTERM');await new Promise<void>(r=>{if(child.exitCode!==null)return r();const t=setTimeout(()=>{child.kill('SIGKILL');r();},4000);child.once('exit',()=>{clearTimeout(t);r();});});provider.closeAllConnections();await new Promise<void>(r=>provider.close(()=>r()));fs.rmSync(root,{recursive:true,force:true});}
