import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import crypto from 'node:crypto';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lulu-real-pty-'));const data=path.join(dir,'data'),workspace=path.join(dir,'workspace');
fs.mkdirSync(data,{mode:0o700});fs.mkdirSync(workspace,{mode:0o700});fs.writeFileSync(path.join(data,'secret'),'fixture-private-only');
process.env.LULU_DATA_DIR=data;process.env.SANDBOX_ROOT=workspace;process.env.LULU_SETUP_TOKEN=crypto.randomBytes(32).toString('hex');process.env.LULU_BASE_PATH='/';
const {authManager}=await import('../server/auth.ts');const {runTerminalSession}=await import('../server/terminalSession.ts');const {classifyToolSecurityTier,shieldRequiresApproval,invocationToolRisk}=await import('../server/shield.ts');
const pw=crypto.randomBytes(24).toString('hex')+'!aA';const setup=await authManager.setupOneTime({username:'test-owner',password:pw,confirmPassword:pw});assert.ok(setup.token);
const c=authManager.inspectCookie('lulu_session='+setup.token,false);assert.ok(c.userId&&c.username&&c.tokenHash&&c.role);const actor={userId:c.userId,username:c.username,sessionHash:c.tokenHash,role:c.role};
const invoke=(args:Record<string,unknown>)=>runTerminalSession(args,actor) as Promise<any>;
const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms));let id='';
async function outputUntil(initial:any,regex:RegExp,limit=30){let text=initial.stdout??'';for(let i=0;i<limit&&!regex.test(text);i++){await wait(100);text+='\n'+(await invoke({action:'read',sessionId:id})).stdout;}assert.match(text,regex);return text;}
try{
 const opened=await invoke({action:'open'});id=opened.sessionId;assert.equal(opened.tty,true);assert.equal(opened.shell,'/bin/bash');assert.equal(opened.availableCommands.bash,true);assert.equal(opened.availableCommands.python3,true);
 assert.equal(typeof opened.availableCommands.git,'boolean');assert.equal(opened.availableCommands.stty,true);assert.equal(opened.availableCommands.tty,true);
 await invoke({action:'write',sessionId:id,input:'stty -echo'});
 const controlling=await invoke({action:'write',sessionId:id,input:"python3 -c 'import os; assert os.isatty(0) and os.isatty(1); assert os.tcgetpgrp(0)==os.getpgrp(); print(chr(80)+chr(84)+chr(89)+chr(95)+chr(79)+chr(75))'"});
 await outputUntil(controlling,/(?:^|\n)PTY_OK(?:\n|$)/);
 const resize=await invoke({action:'resize',sessionId:id,rows:41,cols:99});assert.equal(resize.rows,41);assert.equal(resize.cols,99);
 const observed=await invoke({action:'write',sessionId:id,input:'stty size'});await outputUntil(observed,/(?:^|\n)41 99(?:\n|$)/);
 await assert.rejects(invoke({action:'resize',sessionId:id,rows:1,cols:99}),/dimensions/);
 await invoke({action:'write',sessionId:id,input:'printf proof > /workspace/non-submitted.txt',submit:false});
 assert.equal(fs.existsSync(path.join(workspace,'non-submitted.txt')),false);
 await invoke({action:'write',sessionId:id,input:'\n',submit:false});for(let i=0;i<20&&!fs.existsSync(path.join(workspace,'non-submitted.txt'));i++)await wait(100);
 assert.equal(fs.readFileSync(path.join(workspace,'non-submitted.txt'),'utf8'),'proof');
 const working=await invoke({action:'write',sessionId:id,input:"python3 -c 'import signal,time,sys; signal.signal(signal.SIGINT,lambda *_:(print(chr(73)+chr(78)+chr(84)+chr(69)+chr(82)+chr(82)+chr(85)+chr(80)+chr(84)+chr(69)+chr(68),flush=True),sys.exit(0))); print(chr(82)+chr(69)+chr(65)+chr(68)+chr(89),flush=True); time.sleep(30)'"});await outputUntil(working,/(?:^|\n)READY(?:\n|$)/);
 const interrupted=await invoke({action:'interrupt',sessionId:id});assert.equal(interrupted.interruptDelivered,true);await outputUntil(interrupted,/(?:^|\n)INTERRUPTED(?:\n|$)/);
 const after=await invoke({action:'write',sessionId:id,input:"printf '%s%s\\n' SHELL_ STILL_ALIVE"});await outputUntil(after,/(?:^|\n)SHELL_STILL_ALIVE(?:\n|$)/);
 for(const action of ['resize','interrupt','open','write','close']){const args={action};const risk=invocationToolRisk('terminal_session','mutating',args);const tier=classifyToolSecurityTier('terminal_session',risk,args);assert.equal(tier,3);assert.equal(shieldRequiresApproval('full_access',risk,tier),true);}
 for(const action of ['list','read']){const args={action};const risk=invocationToolRisk('terminal_session','mutating',args);assert.equal(classifyToolSecurityTier('terminal_session',risk,args),1);}
 const background=await invoke({action:'write',sessionId:id,input:"python3 -c 'import time,pathlib; time.sleep(4); pathlib.Path(\"/workspace/escaped-cleanup\").write_text(\"bad\")' &"});
 assert.equal(background.inputAccepted,true);await invoke({action:'close',sessionId:id});await wait(4500);assert.equal(fs.existsSync(path.join(workspace,'escaped-cleanup')),false);
 const closed=await invoke({action:'read',sessionId:id});assert.equal(closed.state,'exited');
 console.log('PASS real controlling PTY, Bash and Python execution, measured stty dimensions, unsubmitted input then Enter, actual foreground SIGINT, interactive continuity, no unavailable-command false claim, Tier3 resize/interrupt/write/close, descendant cleanup.');
}finally{if(id)await invoke({action:'close',sessionId:id}).catch(()=>{});fs.rmSync(dir,{recursive:true,force:true});}
