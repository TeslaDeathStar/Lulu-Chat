import assert from 'node:assert/strict';
import {spawn,type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import sharp from 'sharp';
const base=fs.mkdtempSync(path.join(os.tmpdir(),'lulu-companion-qa-'));const data=path.join(base,'data');fs.mkdirSync(data,{mode:0o700});
const bootstrap=crypto.randomBytes(32).toString('hex'),key=crypto.randomBytes(32).toString('hex');
const listener=net.createServer();await new Promise<void>(r=>listener.listen(0,'127.0.0.1',r));const port=(listener.address() as net.AddressInfo).port;await new Promise<void>(r=>listener.close(()=>r()));const origin='http://127.0.0.1:'+port;
let child:ChildProcess|undefined;
async function boot(){const env={...process.env,NODE_ENV:'production',PORT:String(port),LULU_DATA_DIR:data,LULU_BOOTSTRAP_TOKEN:bootstrap,LULU_MCP_HEADER_KEY:key,LULU_PUBLIC_ORIGIN:origin,LULU_PROVIDER_ORIGINS:'',GEMINI_API_KEY:'',OPENAI_API_KEY:'',MCP_SERVERS_JSON:'',LULU_TRUST_PROXY:''};child=spawn(process.execPath,['--import','tsx','server.ts'],{env,stdio:['ignore','pipe','pipe']});const c=child;let err='';c.stderr?.on('data',d=>err+=d);for(let i=0;i<120;i++){await new Promise(r=>setTimeout(r,100));if(c.exitCode!==null)throw Error('Server failed: '+err.slice(0,800));try{if((await fetch(origin+'/api/auth/status')).ok)return;}catch{}}throw Error('Server failed to start.');}
async function stop(){if(child&&child.exitCode===null){const c=child;c.kill('SIGTERM');await new Promise<void>(r=>c.once('exit',()=>r()));}}
async function req(url:string,method='GET',cookie='',body?:unknown,owner?:string,requestOrigin=origin){const r=await fetch(origin+url,{method,headers:{'Content-Type':'application/json','X-Requested-With':'LuluChat',Origin:requestOrigin,...cookie?{Cookie:cookie}:{},...owner?{'X-Lulu-Companion-Owner':owner}:{}},body:body===undefined?undefined:JSON.stringify(body)});return {status:r.status,data:await r.json(),cookie:r.headers.get('set-cookie')?.split(';')[0]??''};}
async function upload(cookie:string,owner:string,bytes:Uint8Array,mime='image/png',rights=true,requestOrigin=origin){return fetch(origin+'/api/companions/import?name=QA%20art',{method:'POST',headers:{Origin:requestOrigin,'X-Requested-With':'LuluChat','X-Lulu-Companion-Owner':owner,'Content-Type':mime,'X-Lulu-Companion-Rights':rights?'owned-or-authorized':'no',Cookie:cookie},body:bytes as BodyInit});}
async function artwork(cookie:string,owner:string,id:string){return fetch(origin+'/api/companions/'+id+'/artwork',{headers:{Cookie:cookie,'X-Lulu-Companion-Owner':owner}});}
const adminUser={username:'qa-admin',password:'Synthetic QA password!9',confirmPassword:'Synthetic QA password!9'};
const memberUser={username:'qa-member',password:'Synthetic QA member!9',confirmPassword:'Synthetic QA member!9',role:'member'};
try{
 await boot();assert.equal((await req('/api/companions')).status,403);
 const admin=await req('/api/auth/setup','POST','',{...adminUser,bootstrapToken:bootstrap});assert.equal(admin.status,201);
 assert.equal((await req('/api/auth/users','POST',admin.cookie,memberUser)).status,201);const member=await req('/api/auth/login','POST','',memberUser);assert.equal(member.status,200);
 const member2User={...memberUser,username:'qa-member2'};assert.equal((await req('/api/auth/users','POST',admin.cookie,member2User)).status,201);const member2=await req('/api/auth/login','POST','',member2User);assert.equal(member2.status,200);const m2=member2.data.status.userId;const mg2=(await req('/api/companions','GET',member2.cookie,undefined,m2)).data;
 const a=admin.data.status.userId,m=member.data.status.userId;const ag=await req('/api/companions','GET',admin.cookie,undefined,a),mg=await req('/api/companions','GET',member.cookie,undefined,m);assert.equal(ag.status,200);assert.equal(mg.status,200);assert.notEqual(ag.data.ownerId,mg.data.ownerId);assert.deepEqual(ag.data.assets,[]);assert.deepEqual(mg.data.assets,[]);assert.equal(ag.data.selectedId,null);
 assert.equal(ag.data.ownerId,a);assert.equal(mg.data.ownerId,m);assert.equal((await req('/api/companions','GET',member.cookie,undefined,a)).status,403);
 const png=await sharp({create:{width:64,height:32,channels:4,background:{r:20,g:40,b:60,alpha:1}}}).png().toBuffer();
 const jpg=await sharp({create:{width:25,height:40,channels:3,background:'#ff0000'}}).jpeg().withMetadata({orientation:6}).toBuffer();
 const webp=await sharp({create:{width:10,height:10,channels:3,background:'#ffff00'}}).webp().toBuffer();
 assert.equal((await upload(admin.cookie,m,png)).status,403);assert.equal((await upload(admin.cookie,a,png,'image/png',false)).status,400);assert.equal((await upload(admin.cookie,a,png,'image/png',true,'https://evil.invalid')).status,403);
 assert.equal((await upload(admin.cookie,a,Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),'image/svg+xml')).status,415);assert.equal((await upload(admin.cookie,a,png,'image/jpeg')).status,415);assert.equal((await upload(admin.cookie,a,png.subarray(0,35))).status,400);
 assert.equal((await upload(admin.cookie,a,Buffer.alloc(4*1024*1024+1))).status,413);
 const huge=await sharp({create:{width:2049,height:10,channels:3,background:'#fff'}}).png().toBuffer();assert.equal((await upload(admin.cookie,a,huge)).status,400);
 assert.equal((await upload(admin.cookie,a,png)).status,201);const imported=(await req('/api/companions','GET',admin.cookie,undefined,a)).data,id=imported.selectedId;assert.equal(imported.assets.length,1);assert.equal(imported.assets[0].width,64);assert.equal(imported.assets[0].height,32);assert(!JSON.stringify(imported).includes('sha256'));
 const img=await artwork(admin.cookie,a,id);assert.equal(img.status,200);assert.equal(img.headers.get('content-type'),'image/webp');assert.equal(img.headers.get('cache-control'),'private, no-store');assert.equal((await sharp(Buffer.from(await img.arrayBuffer())).metadata()).format,'webp');
 assert.equal((await artwork(member.cookie,m,id)).status,404);assert.equal((await artwork(member.cookie,a,id)).status,403);assert.equal((await artwork('',a,id)).status,401);assert.deepEqual((await req('/api/companions','GET',member.cookie,undefined,m)).data.assets,[]);
 const mi=await upload(member.cookie,m,jpg,'image/jpeg');assert.equal(mi.status,201);const mid=(await mi.json()).selectedId;const mb=Buffer.from(await(await artwork(member.cookie,m,mid)).arrayBuffer());const mm=await sharp(mb).metadata();assert.equal(mm.format,'webp');assert.equal(mm.width,40);assert.equal(mm.height,25);assert.equal(mm.exif,undefined);
 assert.equal((await upload(member.cookie,m,webp,'image/webp')).status,201);assert.deepEqual(mg2.assets,[]);assert.notEqual(mg2.ownerId,m);assert.equal((await artwork(member2.cookie,mg2.ownerId,mid)).status,404);assert.equal((await artwork(member2.cookie,m,mid)).status,403);assert.equal((await req('/api/companions/selection','PUT',member2.cookie,{id:mid},mg2.ownerId)).status,404);assert.equal((await req('/api/companions/selection','PUT',member.cookie,{id},m)).status,404);
 assert.equal((await req('/api/companions/archive','POST',admin.cookie,{id},a)).status,400);assert.equal((await req('/api/companions/archive','POST',admin.cookie,{id,confirmation:'archive'},a)).status,200);assert.equal((await artwork(admin.cookie,a,id)).status,404);const archiveFile=path.join(data,'companions',crypto.createHash('sha256').update(a).digest('hex'),id+'.webp');assert(fs.existsSync(archiveFile));assert.equal(fs.statSync(archiveFile).mode&0o777,0o600);
 await stop();await boot();const after=(await req('/api/companions','GET',admin.cookie,undefined,a)).data;assert.equal(after.assets.length,1);assert(after.assets[0].archivedAt);assert.equal(after.selectedId,null);assert.equal((await req('/api/companions/restore','POST',admin.cookie,{id},a)).status,200);assert.equal((await req('/api/companions/selection','PUT',admin.cookie,{id},a)).status,200);assert.equal((await artwork(admin.cookie,a,id)).status,200);
 assert.equal((await req('/api/companions/selection','PUT',admin.cookie,{id:null},a)).status,200);assert.equal((await req('/api/companions','GET',admin.cookie,undefined,a)).data.selectedId,null);
 const storedMember=(await req('/api/companions','GET',member.cookie,undefined,m)).data;assert.equal(storedMember.assets.length,2);
 assert.equal((await req('/api/auth/logout','POST',admin.cookie)).status,200);assert.equal((await req('/api/companions','GET',admin.cookie,undefined,a)).status,401);assert.equal((await artwork(member.cookie,m,id)).status,404);
 console.log('PASS real authenticated HTTP Companion: PNG/JPEG/WebP decode, metadata stripping/orientation, invalid/oversize/dimension/SVG/CSRF/rights/stale owner rejection, owner isolation, archive/restore, restart, logout.');
}finally{await stop();fs.rmSync(base,{recursive:true,force:true});}
