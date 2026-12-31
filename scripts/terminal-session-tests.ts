import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import crypto from 'node:crypto';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lulu-terminal-real-'));const data=path.join(dir,'data'),workspace=path.join(dir,'workspace');
fs.mkdirSync(data,{mode:0o700});fs.mkdirSync(workspace,{mode:0o700});fs.writeFileSync(path.join(data,'secret'),'fixture only');
process.env.LULU_DATA_DIR=data;process.env.SANDBOX_ROOT=workspace;process.env.LULU_SETUP_TOKEN=crypto.randomBytes(32).toString('hex');process.env.LULU_BASE_PATH='/';process.env.GEMINI_API_KEY='test-secret-marker';
const {authManager}=await import('../server/auth.ts');const {runTerminalSession}=await import('../server/terminalSession.ts');const {classifyToolSecurityTier,shieldRequiresApproval,invocationToolRisk}=await import('../server/shield.ts');
const pw='DisposableTestPassword!42';const setup=await authManager.setupOneTime({username:'test-owner',password:pw,confirmPassword:pw});assert.ok(setup.token);
function actor(token:string){const a=authManager.inspectCookie('lulu_session='+token,false);assert.ok(a.userId&&a.username&&a.role&&a.tokenHash);return {userId:a.userId,username:a.username,role:a.role,sessionHash:a.tokenHash};}
const owner=actor(setup.token!);const second=await authManager.login({username:'test-owner',password:pw},'fixture');assert.ok(second.token);const other=actor(second.token!);
const invoke=(args:Record<string,unknown>)=>runTerminalSession(args,owner);
let id='';
try{
 await assert.rejects(runTerminalSession({action:'open'}),/owner/);
 const memberCreated=await authManager.createUser({username:'fixture-member',password:pw,confirmPassword:pw,role:'member'},owner);assert.ok(memberCreated.ok);const memberLogin=await authManager.login({username:'fixture-member',password:pw},'fixture');assert.ok(memberLogin.token);const member=actor(memberLogin.token!);await assert.rejects(runTerminalSession({action:'list'},member),/owner/);

 assert.equal(shieldRequiresApproval('full_access','mutating',classifyToolSecurityTier('terminal_session','mutating')),true);
 for(const action of ['read','list']) {const args={action};const risk=invocationToolRisk('terminal_session','mutating',args);const tier=classifyToolSecurityTier('terminal_session',risk,args);assert.equal(risk,'read_only');assert.equal(tier,1);assert.equal(shieldRequiresApproval('approve_for_me',risk,tier),false);assert.equal(shieldRequiresApproval('full_access',risk,tier),false);assert.equal(shieldRequiresApproval('ask',risk,tier),true);}
 for(const action of ['write','open','resize','interrupt','close','invalid',undefined]) {const args={action};const risk=invocationToolRisk('terminal_session','mutating',args);const tier=classifyToolSecurityTier('terminal_session',risk,args);assert.equal(tier,3);assert.equal(shieldRequiresApproval('full_access',risk,tier),true);}
 assert.equal(classifyToolSecurityTier('external__terminal_session','read_only',{action:'read'}),3);
 await assert.rejects(invoke({action:'list',input:'touch /workspace/forbidden'}),/Unexpected terminal/);
 const opened=await invoke({action:'open'}) as any;id=opened.sessionId;assert.equal(opened.state,'running');assert.ok(id.startsWith('term-'));assert.equal(opened.tty,true);await invoke({action:'write',sessionId:id,input:'stty -echo'});
 await assert.rejects(runTerminalSession({action:'read',sessionId:id},other),/another login/);
 const first=await invoke({action:'write',sessionId:id,input:'mkdir -p /workspace/sub; cd /workspace/sub; LOCAL_VALUE=47; printf "first:%s\\n" "$LOCAL_VALUE"; printf "fixture" > proof.txt'}) as any;
 let out=first.stdout;for(let i=0;i<8&&!out.includes('first:47');i++){await new Promise(r=>setTimeout(r,100));out+=(await invoke({action:'read',sessionId:id}) as any).stdout;}
 assert.match(out,/first:47/);
 const next=await invoke({action:'write',sessionId:id,input:'pwd; printf "second:%s\\n" "$LOCAL_VALUE"; cat proof.txt; id -u; test -z "$GEMINI_API_KEY" && printf "\\nNO_SECRET\\n"; test ! -f '+JSON.stringify(path.join(data,'secret'))+' && printf "NO_HOST_DATA\\n"; node -e '+JSON.stringify('const n=require("net"); const s=n.connect({host:"127.0.0.1",port:1}); s.on("error",e=>console.log("SOCKET_"+e.code));')}) as any;
 let output=next.stdout;for(let i=0;i<15&&!output.includes('SOCKET_EPERM');i++){await new Promise(r=>setTimeout(r,100));output+=(await invoke({action:'read',sessionId:id}) as any).stdout;}
 assert.match(output,/\/workspace\/sub/);assert.match(output,/second:47/);assert.match(output,/fixture/);assert.match(output,/NO_SECRET/);assert.match(output,/NO_HOST_DATA/);assert.match(output,/SOCKET_EPERM/);
 assert.equal(fs.readFileSync(path.join(workspace,'sub','proof.txt'),'utf8'),'fixture');
 const last=await invoke({action:'write',sessionId:id,input:'exit 7'}) as any;let result=last;for(let i=0;i<20&&result.state!=='exited';i++){await new Promise(r=>setTimeout(r,100));result=await invoke({action:'read',sessionId:id}) as any;}
 assert.equal(result.state,'exited');assert.equal(result.exitCode,7);
 await assert.rejects(invoke({action:'write',sessionId:id,input:'pwd'}),/exited/);
 const session2=await invoke({action:'open'}) as any;id=session2.sessionId;assert.notEqual(id,opened.sessionId);await invoke({action:'close',sessionId:id});
 console.log('PASS real isolated persistent shell: cwd, variable, file, output, exit status, second-login denied, owner-only, exact approval tier, host data/secret/network isolation, close.');
}finally{if(id)await invoke({action:'close',sessionId:id}).catch(()=>{});fs.rmSync(dir,{recursive:true,force:true});}
