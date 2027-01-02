import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import {spawn,type ChildProcess} from 'node:child_process';
import WebSocket from 'ws';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'lulu-provider-auth-browser-'));
const data=path.join(root,'data'),browserProfile=path.join(root,'browser');fs.mkdirSync(data,{mode:0o700});fs.mkdirSync(browserProfile,{mode:0o700});
const setupToken=crypto.randomBytes(32).toString('hex'),username='qa-provider-browser',password='Synthetic Browser QA!9';
const listener=net.createServer();await new Promise<void>(r=>listener.listen(0,'127.0.0.1',r));const address=listener.address();assert.ok(address&&typeof address!=='string');const port=address.port;await new Promise<void>(r=>listener.close(()=>r()));const origin='http://127.0.0.1:'+port;
const wait=async<T>(fn:()=>Promise<T|undefined>|T|undefined,ms=20000):Promise<T>=>{const deadline=Date.now()+ms;let last:unknown;while(Date.now()<deadline){try{const v=await fn();if(v!==undefined)return v;}catch(e){last=e;}await new Promise(r=>setTimeout(r,100));}throw Error('Timed out waiting for actual browser state. '+String(last??''));};
let server:ChildProcess|undefined,browser:ChildProcess|undefined,ws:WebSocket|undefined;
try{
 server=spawn(process.execPath,['--import','tsx','server.ts'],{env:{...process.env,NODE_ENV:'production',PORT:String(port),LULU_DATA_DIR:data,LULU_BOOTSTRAP_TOKEN:setupToken,LULU_PUBLIC_ORIGIN:origin,LULU_GEMINI_ADULT_PROFESSIONAL_ENABLED:'true',GEMINI_API_KEY:'',GOOGLE_API_KEY:'',OPENAI_API_KEY:'',MCP_SERVERS_JSON:'',LULU_TRUST_PROXY:''},stdio:['ignore','pipe','pipe']});
 let logs='';server.stderr?.on('data',d=>logs+=String(d));server.stdout?.on('data',d=>logs+=String(d));
 await wait(async()=>{if(server?.exitCode!==null)throw Error(logs);return (await fetch(origin+'/api/auth/status')).ok?true:undefined;});
 const setup=await fetch(origin+'/api/auth/setup',{method:'POST',headers:{'Content-Type':'application/json','X-Requested-With':'LuluChat',Origin:origin},body:JSON.stringify({username,password,confirmPassword:password,bootstrapToken:setupToken})});assert.equal(setup.status,201);const cookie=setup.headers.get('set-cookie')?.split(';')[0];assert.ok(cookie);
 browser=spawn(process.env.CHROMIUM_BIN||'/usr/bin/chromium',['--headless','--disable-dev-shm-usage','--disable-background-networking','--disable-extensions','--no-first-run','--no-default-browser-check','--window-size=1440,900','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1','--user-data-dir='+browserProfile,'about:blank'],{stdio:'ignore'});
 const debugPort=await wait(()=>fs.existsSync(path.join(browserProfile,'DevToolsActivePort'))?fs.readFileSync(path.join(browserProfile,'DevToolsActivePort'),'utf8').split('\n')[0]:undefined);
 const target=await wait(async()=>((await(await fetch('http://127.0.0.1:'+debugPort+'/json/list')).json()) as {type:string;webSocketDebuggerUrl:string}[]).find(t=>t.type==='page'));
 ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise<void>((r,j)=>{ws!.once('open',r);ws!.once('error',j);});
 let id=0;const pending=new Map<number,{resolve:(v:any)=>void;reject:(e:Error)=>void}>();
 ws.on('message',raw=>{const v=JSON.parse(raw.toString()),p=pending.get(v.id);if(p){pending.delete(v.id);v.error?p.reject(Error(v.error.message)):p.resolve(v.result);}});
 function cdp(method:string,params:Record<string,unknown>={}){return new Promise<any>((resolve,reject)=>{const rid=++id;pending.set(rid,{resolve,reject});ws!.send(JSON.stringify({id:rid,method,params}));});}
 async function evaluate<T>(expression:string):Promise<T>{const r=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??'Evaluation failed');return r.result.value as T;}
 const text=()=>evaluate<string>('document.body.innerText');
 const seen=async(needle:string)=>{try{return await wait(async()=>((await text()).includes(needle)?true:undefined));}catch(e){throw Error('Missing UI: '+needle+' | actual: '+(await text()).slice(0,5000),{cause:e});}};
 const click=async(label:string,exact=true)=>{await evaluate(`(()=>{const e=Array.from(document.querySelectorAll('button')).find(x=>${exact?'x.textContent?.trim()===':'x.textContent?.trim().startsWith('}${JSON.stringify(label)}${exact?'':')'});if(!e)throw Error('Button not found');e.click();return true;})()`);};
 await cdp('Network.enable');await cdp('Page.enable');
 const split=cookie.indexOf('=');assert.equal((await cdp('Network.setCookie',{url:origin,name:cookie.slice(0,split),value:cookie.slice(split+1),httpOnly:true,path:'/'})).success,true);
 await cdp('Page.addScriptToEvaluateOnNewDocument',{source:"if(location.origin==="+JSON.stringify(origin)+"){sessionStorage.setItem('lulu.workspace.location.v1:"+username+"',"+JSON.stringify(JSON.stringify({nav:'settings',settingsTab:'profiles',conversationId:null,profileId:'profile-gemini-helium'}))+");}"});
 await cdp('Page.navigate',{url:origin+'/'});
 await seen('Fetch live models');await click('Fetch live models');await seen('Failed to fetch models: HTTP 401: Gemini API credential is not configured for this connection.');
 assert.ok(!(await text()).includes('Sign in to Lulu Chat'));assert.equal(await evaluate<boolean>("fetch('/api/auth/status').then(r=>r.json()).then(x=>x.authenticated)"),true);
 await click('Gemini Live',false);await seen('Fetch live voices');await click('Fetch live voices');await seen('Failed to fetch voices: HTTP 401: Gemini API credential is not configured for this connection.');
 assert.ok(!(await text()).includes('Sign in to Lulu Chat'));assert.equal(await evaluate<boolean>("fetch('/api/auth/status').then(r=>r.json()).then(x=>x.authenticated)"),true);
 const shotDir=process.env.LULU_QA_OUTPUT;if(shotDir){const shot=await cdp('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});fs.writeFileSync(path.join(shotDir,'provider-auth-boundary-settings.png'),Buffer.from(shot.data,'base64'));}
 await evaluate("fetch('/api/auth/logout',{method:'POST',headers:{'X-Requested-With':'LuluChat'}}).then(r=>r.ok)");await click('Fetch live voices');await seen('Sign in to Lulu Chat');
 console.log('PASS actual built public Chromium Settings: missing models and voices display errors without leaving authenticated workspace; subsequent genuine session logout displays sign-in.');
}finally{ws?.close();if(browser&&browser.exitCode===null){browser.kill('SIGTERM');await new Promise<void>(r=>browser!.once('exit',()=>r()));}if(server&&server.exitCode===null){server.kill('SIGTERM');await new Promise<void>(r=>server!.once('exit',()=>r()));}fs.rmSync(root,{recursive:true,force:true});}
