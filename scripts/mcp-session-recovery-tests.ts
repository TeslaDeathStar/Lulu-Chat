import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {HttpMcpConnection} from '../server/mcpBridge.ts';

const calc = {name:'network_subnet_calculate',description:'Calculate a subnet',inputSchema:{type:'object',properties:{cidr:{type:'string'}}},annotations:{readOnlyHint:true}};
const mutate = {name:'change_service',description:'Modify a service',inputSchema:{type:'object',properties:{}},annotations:{destructiveHint:true}};

async function fixture() {
  let generation=0, valid='', calls=0, changes=0, initCount=0, invalidateEveryCall=false, badCall=false, changedSchema=false;
  const server=createServer(async (req,res)=>{
    const chunks:Buffer[]=[];for await(const b of req) chunks.push(Buffer.from(b));
    const rpc=JSON.parse(Buffer.concat(chunks).toString());
    const sid=req.headers['mcp-session-id'];
    const reply=(result:unknown)=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify({jsonrpc:'2.0',id:rpc.id,result}));};
    if(rpc.method==='initialize'){
      assert.equal(sid,undefined); initCount++;valid='fixture-'+(++generation);res.setHeader('Mcp-Session-Id',valid);reply({protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'session-test',version:'1.0'}});return;
    }
    if(sid!==valid||!valid){res.statusCode=404;res.end('Session not found');return;}
    if(rpc.method==='notifications/initialized'){res.statusCode=202;res.end();return;}
    if(rpc.method==='tools/list'){reply({tools:[changedSchema?{...calc,inputSchema:{type:'object',properties:{different:{type:'string'}}}}:calc,mutate]});return;}
    if(rpc.method==='tools/call'){
      if(invalidateEveryCall){valid='';res.statusCode=404;res.end('Session not found');return;}
      if(badCall){res.statusCode=500;res.end('Internal error');return;}
      calls++;if(rpc.params.name===mutate.name)changes++;
      reply({content:[{type:'text',text:'execution receipt'}],structuredContent:{state:'complete'},isError:false});return;
    }
    res.statusCode=400;res.end('Unexpected RPC');
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=(server.address() as {port:number}).port;
  const conn=new HttpMcpConnection({id:'fixture',name:'Session Test',transport:'http',enabled:true,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),url:'http://127.0.0.1:'+port+'/mcp'});
  await conn.connect();assert.equal(conn.status,'connected');assert.equal(conn.tools.length,2);
  return {conn,expire(){valid=''},repeatExpiry(){invalidateEveryCall=true},fail(){badCall=true},alterSchema(){changedSchema=true},counts(){return{calls,changes,initCount}},async close(){conn.close();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}};
}

test('expired session reconnects and retries approved read-only call once',async()=>{const f=await fixture();try{f.expire();const out=await f.conn.callTool(calc.name,{cidr:'192.0.2.10/24'}) as {isError:boolean};assert.equal(out.isError,false);assert.deepEqual(f.counts(),{calls:1,changes:0,initCount:2});assert.equal(f.conn.status,'connected');}finally{await f.close();}});
test('expired session reconnects but never automatically replays mutating call',async()=>{const f=await fixture();try{f.expire();await assert.rejects(f.conn.callTool(mutate.name,{}),/approval|not replayed/i);assert.deepEqual(f.counts(),{calls:0,changes:0,initCount:2});assert.equal(f.conn.status,'connected');}finally{await f.close();}});
test('concurrent expiration shares reconnect and does not duplicate calls',async()=>{const f=await fixture();try{f.expire();await Promise.all([f.conn.callTool(calc.name,{}),f.conn.callTool(calc.name,{})]);assert.deepEqual(f.counts(),{calls:2,changes:0,initCount:2});}finally{await f.close();}});
test('repeated session rejection is bounded',async()=>{const f=await fixture();try{f.repeatExpiry();await assert.rejects(f.conn.callTool(calc.name,{}),/404|session/i);assert.deepEqual(f.counts(),{calls:0,changes:0,initCount:2});}finally{await f.close();}});
test('ordinary 500 does not reconnect or replay',async()=>{const f=await fixture();try{f.fail();await assert.rejects(f.conn.callTool(calc.name,{}),/500/i);assert.deepEqual(f.counts(),{calls:0,changes:0,initCount:1});}finally{await f.close();}});
test('change of approved tool schema prevents automatic retry',async()=>{const f=await fixture();try{f.expire();f.alterSchema();await assert.rejects(f.conn.callTool(calc.name,{}),/changed|approval|not replayed/i);assert.deepEqual(f.counts(),{calls:0,changes:0,initCount:2});}finally{await f.close();}});
test('inventory refresh also recovers expired session',async()=>{const f=await fixture();try{f.expire();assert.equal((await f.conn.refreshTools()).length,2);assert.deepEqual(f.counts(),{calls:0,changes:0,initCount:2});}finally{await f.close();}});
test('aborted operation never sends a call',async()=>{const f=await fixture();try{const c=new AbortController();c.abort();await assert.rejects(f.conn.callTool(calc.name,{},c.signal),/abort/i);assert.deepEqual(f.counts(),{calls:0,changes:0,initCount:1});}finally{await f.close();}});
test('closed connector cannot reconnect or execute a stale approval',async()=>{const f=await fixture();try{f.conn.close();await assert.rejects(f.conn.callTool(calc.name,{}),/not connected|closed/i);assert.deepEqual(f.counts(),{calls:0,changes:0,initCount:1});}finally{await f.close();}});
