import crypto from 'node:crypto';
import fs from 'node:fs';
import type {ChildProcess} from 'node:child_process';
import {authManager,type AuthenticatedSessionContext} from './auth.ts';
import {spawnIsolatedProcess,waitForWorkerBoundary} from './candidateDisposableWorker.ts';
import {sanitizeTextOutput} from './sanitize.ts';
import {builtinArgumentError} from './toolArguments.ts';

const MAX=64*1024, IDLE=10*60_000, HARD=30*60_000, LIMIT=3;
type Pending={resolve:(value:Record<string,unknown>)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>};
type Session={id:string;actor:AuthenticatedSessionContext;child:ChildProcess;created:number;last:number;out:Buffer;err:Buffer;dropped:number;state:'starting'|'running'|'closing'|'exited'|'failed';code:number|null;signal:NodeJS.Signals|number|null;failure?:string;tty:boolean;shell:string;rows:number;cols:number;commands:Record<string,boolean>;pending:Map<number,Pending>;sequence:number;raw:string};
const sessions=new Map<string,Session>();
function owner(actor?:AuthenticatedSessionContext):AuthenticatedSessionContext{
  if(!actor||actor.role!=='admin'||!authManager.isSessionActive(actor))throw Error('Active workspace owner session required.');
  return actor;
}
function same(s:Session,a:AuthenticatedSessionContext){return s.actor.userId===a.userId&&s.actor.sessionHash===a.sessionHash;}
function rejectPending(s:Session,error:Error){for(const p of s.pending.values()){clearTimeout(p.timer);p.reject(error);}s.pending.clear();}
function terminate(s:Session){if(s.state==='running'||s.state==='starting'){s.state='closing';rejectPending(s,Error('Terminal closed.'));s.child.kill('SIGKILL');}}
function sweep(){const now=Date.now();for(const [id,s] of sessions){if(!authManager.isSessionActive(s.actor)||now-s.last>IDLE||now-s.created>HARD){terminate(s);sessions.delete(id);}}}
const timer=setInterval(sweep,10_000);timer.unref();
function append(s:Session,key:'out'|'err',chunk:Buffer){const all=Buffer.concat([s[key],chunk]);const drop=Math.max(0,all.length-MAX);s.dropped+=drop;s[key]=all.subarray(drop);}
function terminalText(raw:Buffer):string{
  return sanitizeTextOutput(raw.toString('utf8').replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g,'').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'').replace(/\x1b[@-_]/g,'').replace(/\r\n/g,'\n').replace(/\r/g,'\n'),MAX);
}
function describe(s:Session,drain=false){const result={sessionId:s.id,state:s.state,shell:s.shell,workspace:'/workspace',network:'isolated',tty:s.tty,rows:s.rows,cols:s.cols,availableCommands:s.commands,startedAt:new Date(s.created).toISOString(),stdout:terminalText(s.out),stderr:terminalText(s.err),omittedOutputBytes:s.dropped,exitCode:s.code,signal:s.signal,error:s.failure,outputMode:'combined PTY terminal stream; control sequences removed from text receipt'};if(drain){s.out=Buffer.alloc(0);s.err=Buffer.alloc(0);s.dropped=0;}return result;}
async function open(a:AuthenticatedSessionContext){
  if([...sessions.values()].filter(s=>same(s,a)&&['starting','running','closing'].includes(s.state)).length>=LIMIT)throw Error('Maximum three active terminals. Close an existing terminal first.');
  if(sessions.size>=24)throw Error('Terminal registry full; close or wait for existing sessions to expire.');
  const helper=fs.readFileSync(new URL('./terminalPtyWorker.py',import.meta.url),'utf8');
  const child=spawnIsolatedProcess('/usr/bin/python3',['-I','-S','-u','-c',helper],{stdio:['pipe','pipe','pipe']});
  const s:Session={id:'term-'+crypto.randomUUID(),actor:{...a},child,created:Date.now(),last:Date.now(),out:Buffer.alloc(0),err:Buffer.alloc(0),dropped:0,state:'starting',code:null,signal:null,tty:false,shell:'',rows:0,cols:0,commands:{},pending:new Map(),sequence:0,raw:''};
  sessions.set(s.id,s);
  let resolveReady!:()=>void,rejectReady!:(err:Error)=>void;
  const ready=new Promise<void>((resolve,reject)=>{resolveReady=resolve;rejectReady=reject;});void ready.catch(()=>{});
  const fail=(error:Error)=>{s.failure=sanitizeTextOutput(error.message);rejectReady(error);rejectPending(s,error);terminate(s);};
  const readyTimer=setTimeout(()=>fail(Error('Real PTY worker did not initialize. Curated runtime must include trusted Python 3 and devpts.')),5000);
  child.stderr?.on('data',(b:Buffer)=>append(s,'err',b));
  child.stdout?.on('data',(b:Buffer)=>{
    s.raw+=b.toString('utf8');
    let i:number;
    try{
      while((i=s.raw.indexOf('\n'))>=0){
        const line=s.raw.slice(0,i);s.raw=s.raw.slice(i+1);if(line.length>16000)throw Error('Invalid PTY frame.');
        const f=JSON.parse(line);
        if(f.type==='ready'&&f.tty===true&&['/bin/bash','/bin/sh'].includes(f.shell)&&Number.isInteger(f.rows)&&Number.isInteger(f.cols)&&f.commands&&typeof f.commands==='object'){
          if(s.tty)throw Error('Duplicate PTY initialization.');
          s.tty=true;s.shell=f.shell;s.rows=f.rows;s.cols=f.cols;s.commands={};
          for(const name of ['bash','python3','git','node','stty','tty'])s.commands[name]=f.commands[name]===true;
          resolveReady();
        }else if(f.type==='output'&&typeof f.data==='string'&&/^[A-Za-z0-9+/]*={0,2}$/.test(f.data)){append(s,'out',Buffer.from(f.data,'base64'));}
        else if(f.type==='ack'&&Number.isInteger(f.id)){const p=s.pending.get(f.id);if(p){s.pending.delete(f.id);clearTimeout(p.timer);if(Number.isInteger(f.rows)&&Number.isInteger(f.cols)){s.rows=f.rows;s.cols=f.cols;}p.resolve(f);}}
        else if(f.type==='exit'){s.code=Number.isInteger(f.code)?f.code:null;s.signal=Number.isInteger(f.signal)?f.signal:null;}
        else if(f.type==='failure')throw Error('PTY worker: '+String(f.error??'failed').slice(0,160));
        else throw Error('Invalid PTY frame.');
      }
      if(s.raw.length>16000)throw Error('Unterminated PTY frame.');
    }catch(e){fail(e instanceof Error?e:Error('PTY worker protocol failed.'));}
  });
  child.stdin?.on('error',err=>fail(err));
  child.once('error',err=>{s.state='failed';s.failure=sanitizeTextOutput(err.message);rejectReady(err);rejectPending(s,err);});
  child.once('close',(code,signal)=>{
    if(!s.tty)rejectReady(Error('Real PTY worker unavailable: '+(terminalText(s.err)||'curated runtime requires trusted Python 3 and devpts.')));
    rejectPending(s,Error('Terminal exited.'));s.state=s.failure?'failed':'exited';
    s.code=s.code??(s.signal===null?code:null);s.signal=s.signal??signal;
  });
  try{
    await Promise.all([waitForWorkerBoundary(child),ready]);
    if(s.state!=='starting'||!authManager.isSessionActive(a))throw Error(s.failure||'Shell terminated or the owner session expired during startup.');
    s.state='running';return describe(s);
  }catch(err){terminate(s);sessions.delete(s.id);throw err;}finally{clearTimeout(readyTimer);}
}
async function control(s:Session,frame:Record<string,unknown>):Promise<void>{
  if(s.state!=='running'||!s.child.stdin?.writable)throw Error('Terminal has exited. Open a new session.');
  if(s.pending.size>=1||s.child.stdin.writableLength>8192)throw Error('Terminal input queue is busy; read output or interrupt after the pending action resolves.');
  const id=++s.sequence;
  await new Promise<Record<string,unknown>>((resolve,reject)=>{
    const timer=setTimeout(()=>{
      s.pending.delete(id);reject(Error('PTY input was not acknowledged; session closed to prevent delayed execution.'));terminate(s);
    },5000);
    s.pending.set(id,{resolve,reject,timer});
    s.child.stdin!.write(JSON.stringify({id,...frame})+'\n',err=>{if(err){const p=s.pending.get(id);if(p){clearTimeout(p.timer);s.pending.delete(id);p.reject(err);}terminate(s);}});
  });
}
export async function runTerminalSession(args:Record<string,unknown>,actor?:AuthenticatedSessionContext){
  const a=owner(actor);const error=builtinArgumentError('terminal_session',args);if(error)throw Error(error);sweep();
  if(args.action==='open')return open(a);
  if(args.action==='list')return {sessions:[...sessions.values()].filter(s=>same(s,a)).map(s=>({sessionId:s.id,state:s.state,tty:s.tty,shell:s.shell,rows:s.rows,cols:s.cols,startedAt:new Date(s.created).toISOString()}))};
  const id=args.sessionId;if(typeof id!=='string')throw Error('A terminal session ID is required.');
  const s=sessions.get(id);if(!s||!same(s,a))throw Error('Terminal session is unavailable, expired or belongs to another login.');
  s.last=Date.now();
  if(args.action==='close'){terminate(s);return describe(s,true);}
  if(args.action==='read')return describe(s,true);
  if(args.action==='resize'){
    await control(s,{action:'resize',rows:args.rows,cols:args.cols});
    if(s.rows!==args.rows||s.cols!==args.cols)throw Error('PTY dimensions were not confirmed.');
    return describe(s,true);
  }
  if(args.action==='interrupt'){await control(s,{action:'interrupt'});await new Promise(resolve=>setTimeout(resolve,250));return {...describe(s,true),interruptDelivered:true};}
  if(args.action!=='write')throw Error('Choose open, list, write, read, resize, interrupt or close.');
  const input=args.input as string;
  const bytes=args.submit!==false&&!input.endsWith('\n')?input+'\n':input;
  await control(s,{action:'write',input:bytes});
  await new Promise(resolve=>setTimeout(resolve,250));
  return {...describe(s,true),inputAccepted:true,completion:'not asserted; read the terminal output to observe the command result'};
}
