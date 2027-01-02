import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {test,after} from 'node:test';
import express from 'express';
import {build} from 'esbuild';
import WebSocket from 'ws';
const browserBin=process.env.CHROMIUM_BIN||'/usr/bin/chromium';const check=spawnSync(browserBin,['--version'],{encoding:'utf8'});if(check.status!==0)throw Error('UI QA blocked: configure a working CHROMIUM_BIN.');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'lulu-role-ui-qa-'));fs.chmodSync(root,0o700);
const bundles=new Map<string,Buffer>();
for(const variant of ['public','dev']){
 const bundle=await build({stdin:{contents:"import React from 'react';import {createRoot} from 'react-dom/client';import App from './src/App';createRoot(document.getElementById('root')!).render(<App/>);",resolveDir:process.cwd(),loader:'tsx'},bundle:true,write:false,platform:'browser',format:'iife',jsx:'automatic',define:{'import.meta.env':JSON.stringify({VITE_LULU_DEPLOYMENT_VARIANT:variant}),'process.env.NODE_ENV':'"production"'},plugins:[{name:'qa-icon-only',setup(b){b.onResolve({filter:/\.jpg$/},()=>({path:'qa-icon',namespace:'qa-icon'}));b.onLoad({filter:/.*/,namespace:'qa-icon'},()=>({contents:'export default "data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2224%22 height=%2224%22%3E%3Ccircle cx=%2212%22 cy=%2212%22 r=%228%22 fill=%22%23888%22/%3E%3C/svg%3E"'}));}}]});
 bundles.set(variant,Buffer.from(bundle.outputFiles[0].contents));
}
const app=express();const requests:{role:string;path:string;method:string}[]=[];const profile={id:'profile-gemini-helium',name:'Synthetic chat model',systemPrompt:'QA only',providerType:'gemini_api',model:'fixture-model',voiceName:'',localServiceUrl:'',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
const roleOf=(cookie:string|undefined)=>cookie?.includes('qa-role=admin')?'admin':'member';
app.get('/fixture',(req,res)=>{const role=req.query.role==='admin'?'admin':'member';const tab=req.query.tab==='shield'?'shield':req.query.tab==='appearance'?'appearance':req.query.tab==='providers'?'providers':'mcp';const variant=req.query.variant==='dev'?'dev':'public';res.setHeader('Set-Cookie','qa-role='+role+'; Path=/; HttpOnly; SameSite=Strict');const seed=JSON.stringify({nav:'settings',settingsTab:tab,conversationId:null,profileId:profile.id});
 res.type('html').send('<html><body><div id="root"></div><script>sessionStorage.setItem("lulu.workspace.location.v1:synthetic-'+role+'",'+JSON.stringify(seed)+')</script><script src="/'+variant+'.js"></script></body></html>')});
app.get('/:variant.js',(req,res)=>{const b=bundles.get(req.params.variant);if(!b)return res.status(404).end();res.type('js').send(b)});
app.use('/api',(req,res,next)=>{const role=roleOf(req.headers.cookie);requests.push({role,path:req.path,method:req.method});if(role==='member'&&(/^\/(?:tools|mcp|model-providers|auth\/(?:audit|users|settings|wipe))\b/.test(req.path)))return res.status(403).json({error:'Forbidden fixture endpoint'});next()});
app.get('/api/auth/status',(req,res)=>{const role=roleOf(req.headers.cookie);res.json({initialized:true,authenticated:true,username:'synthetic-'+role,userId:'synthetic-'+role,role,idleTimeoutMinutes:0})});
app.get('/api/profiles',(_req,res)=>res.json({profiles:[profile]}));app.get('/api/conversations',(_req,res)=>res.json({conversations:[]}));
app.get('/api/tools',(_req,res)=>res.json({servers:[],tools:[],builtinTools:[],pendingApprovals:[],builtinConfig:{sandboxRoot:'',netAllowlist:[],sshAllowlist:[]}}));app.get('/api/mcp/servers',(_req,res)=>res.json({servers:[]}));
app.get('/api/auth/users',(_req,res)=>res.json({users:[]}));app.get('/api/auth/audit',(_req,res)=>res.json({entries:[]}));
app.use('/api',(_req,res)=>res.status(404).json({error:'Unexpected fixture endpoint'}));
const listener=app.listen(0,'127.0.0.1');await new Promise<void>((r,j)=>{listener.once('listening',r);listener.once('error',j)});const addr=listener.address();assert.ok(addr&&typeof addr==='object');const origin='http://127.0.0.1:'+addr.port;
const browserProfile=path.join(root,'browser');fs.mkdirSync(browserProfile,{mode:0o700});
const chromium=spawn(browserBin,['--headless','--disable-dev-shm-usage','--disable-background-networking','--disable-extensions','--no-first-run','--no-default-browser-check','--window-size=1280,900','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1','--user-data-dir='+browserProfile,origin+'/fixture?role=member&tab=mcp'],{stdio:'ignore'});
const wait=async<T>(fn:()=>Promise<T|undefined>|T|undefined,ms=15000):Promise<T>=>{const end=Date.now()+ms;while(Date.now()<end){try{const v=await fn();if(v!==undefined)return v;}catch{}await new Promise(r=>setTimeout(r,100));}throw Error('Timed out waiting for browser state');};
const port=await wait(()=>fs.existsSync(path.join(browserProfile,'DevToolsActivePort'))?fs.readFileSync(path.join(browserProfile,'DevToolsActivePort'),'utf8').split('\n')[0]:undefined);
const target=await wait(async()=>{const tabs=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json() as {type:string;url:string;webSocketDebuggerUrl:string}[];return tabs.find(t=>t.type==='page'&&t.url.startsWith(origin+'/fixture'))});
const ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise<void>((r,j)=>{ws.once('open',r);ws.once('error',j)});
let id=0;const pending=new Map<number,{resolve:(v:any)=>void;reject:(e:Error)=>void}>();ws.on('message',raw=>{const v=JSON.parse(raw.toString());const p=pending.get(v.id);if(p){pending.delete(v.id);v.error?p.reject(Error(v.error.message)):p.resolve(v.result)}});
function cdp(method:string,params:Record<string,unknown>={}){return new Promise<any>((resolve,reject)=>{const requestId=++id;pending.set(requestId,{resolve,reject});ws.send(JSON.stringify({id:requestId,method,params}))})}
async function evaluate<T>(expression:string):Promise<T>{const r=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??'Page evaluation failed');return r.result.value as T}
const text=()=>evaluate<string>('document.body.innerText');
const seen=(needle:string)=>wait(async()=>((await text()).includes(needle)?true:undefined));
const clickText=(label:string)=>evaluate(`(()=>{const e=Array.from(document.querySelectorAll('button')).find(x=>x.textContent?.trim()===${JSON.stringify(label)});if(!e)throw Error('Missing button '+${JSON.stringify(label)});e.click();return true})()`);
const clickContaining=(label:string)=>evaluate(`(()=>{const e=Array.from(document.querySelectorAll('button')).find(x=>x.textContent?.trim().startsWith(${JSON.stringify(label)}));if(!e)throw Error('Missing button '+${JSON.stringify(label)});e.click();return true})()`);
const navigate=async(query:string)=>{await cdp('Page.navigate',{url:origin+'/fixture?'+query});await wait(async()=>((await evaluate<string>('location.search'))==='?'+query?true:undefined));};
test('member direct restored MCP and Shield settings clamp to ordinary settings; no admin API/control, chat composer remains',async()=>{
 await seen('Available model profiles');assert.match(await text(),/Member/);assert.equal(await evaluate<number>("document.querySelectorAll('[data-minimum-capability=admin]').length"),0);assert.equal(await evaluate<number>("document.querySelectorAll('[data-minimum-capability=user]').length")>0,true);
 assert.ok(!(await text()).includes('MCP Tool Connector'));assert.ok(!(await text()).includes('Model Providers & Gateways'));assert.ok(!(await text()).includes('Shield & Security'));assert.ok(!(await text()).includes('Clear & exit'));
 await clickContaining('Appearance');await seen('Appearance');
 await clickText('Back to app');await wait(async()=>await evaluate("!!document.querySelector('textarea.lulu-composer-input')")?true:undefined);
 assert.equal(await evaluate("!!document.querySelector('[aria-label=\"Configure Tools & MCP\"]')"),false);
 assert.equal(await evaluate("!!document.querySelector('[aria-label^=\"Shield security policy\"]')"),false);
 await navigate('role=member&tab=shield');await seen('Available model profiles');
 await navigate('role=member&tab=providers');await seen('Available model profiles');assert.equal(await evaluate<number>("document.querySelectorAll('[data-minimum-capability=admin]').length"),0);
 const bad=requests.filter(x=>x.role==='member'&&/^\/(?:tools|mcp|model-providers|auth\/(?:audit|users|settings|wipe))\b/.test(x.path));assert.deepEqual(bad,[]);
});
test('admin direct restored MCP settings retains authorized controls with amber/green labels; Dev name grants no extra role',async()=>{
 await navigate('role=admin&tab=mcp');await seen('MCP Tool Connector');await seen('Administrator');
 assert.equal(await evaluate<number>("document.querySelectorAll('[data-minimum-capability=admin]').length")>0,true);assert.equal(await evaluate<number>("document.querySelectorAll('[data-minimum-capability=user]').length")>0,true);assert.equal(await evaluate<number>("document.querySelectorAll('[data-minimum-capability=developer]').length"),0);
 assert.ok(requests.some(x=>x.role==='admin'&&x.path==='/tools'));assert.equal(await evaluate('document.title'),'Lulu Chat');
 await navigate('role=member&tab=mcp&variant=dev');await seen('Available model profiles');assert.equal(await evaluate('document.title'),'Lulu Chat Dev');assert.equal(await evaluate<number>("document.querySelectorAll('[data-minimum-capability=admin],[data-minimum-capability=developer]').length"),0);
});
after(async()=>{ws.close();chromium.kill('SIGTERM');await new Promise<void>(r=>listener.close(()=>r()));fs.rmSync(root,{recursive:true,force:true})});
