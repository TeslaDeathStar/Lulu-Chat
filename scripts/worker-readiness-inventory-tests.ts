import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'lulu-worker-inventory-'));fs.chmodSync(root,0o700);
const data=path.join(root,'data'),sandbox=path.join(root,'workspace');fs.mkdirSync(data,{mode:0o700});fs.mkdirSync(sandbox,{mode:0o700});process.env.LULU_DATA_DIR=data;process.env.SANDBOX_ROOT=sandbox;
const pty=process.env.LULU_WORKER_ROOTFS;assert(pty,'Qualified read-only PTY fixture rootfs required.');
const {builtinToolsManager}=await import('../server/builtinTools.ts');
const {isStrictLegacyWorkerReady}=await import('../server/osWorker.ts');
const {StdioMcpConnection}=await import('../server/mcpBridge.ts');
try{
 assert.equal(isStrictLegacyWorkerReady(),false,'This fixture specifically qualifies a host with unavailable strict legacy worker.');
 const tools=builtinToolsManager.getTools();assert(tools.some(t=>t.name==='terminal_session'));
 for(const name of ['proc_run','proc_kill','ssh_exec']){assert(!tools.some(t=>t.name===name));assert.equal(builtinToolsManager.resolveTool(name),null);}
 fs.writeFileSync(path.join(sandbox,'actual.txt'),'actual fallback receipt');
 const search=await builtinToolsManager.executeTool('rg_search',{pattern:'actual fallback receipt',path:'.'});assert.equal(search.ok,true);assert.match(JSON.stringify(search.output),/actual fallback receipt/);
 const c=new StdioMcpConnection({id:'synthetic',name:'Strict worker unsupported',transport:'stdio',command:'/bin/true',args:[],enabled:true,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()});
 await c.connect();assert.equal(c.status,'failed');assert.equal(c.tools.length,0);assert.match(c.lastError??'',/Strict.*isolation/);c.close();
 delete process.env.LULU_WORKER_ROOTFS;assert(!builtinToolsManager.getTools().some(t=>t.name==='terminal_session'));assert.equal(builtinToolsManager.resolveTool('terminal_session'),null);
 process.env.LULU_WORKER_ROOTFS=pty;assert(builtinToolsManager.getTools().some(t=>t.name==='terminal_session'));
 console.log('PASS unsupported legacy worker excluded from executable inventory and direct tool resolution; failed stdio MCP lists zero actual tools; real search fallback returns actual file; valid immutable PTY remains advertised, missing rootfs hides PTY.');
}finally{fs.rmSync(root,{recursive:true,force:true});}
