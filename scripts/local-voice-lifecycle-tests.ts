import assert from 'node:assert/strict';
import {createServer} from 'vite';
import {validateWhisperWav} from '../server/whisperSpeech.ts';
const originalFetch=globalThis.fetch,nav=Object.getOwnPropertyDescriptor(globalThis,'navigator'),win=Object.getOwnPropertyDescriptor(globalThis,'window'),audioCtx=Object.getOwnPropertyDescriptor(globalThis,'AudioContext');
let processor:any,stopped=0,closed=0,played=0,permissionDenied=false,empty=false,transcriptions=0,ttsCalls=0;
const track=()=>({stop:()=>{stopped++;}});
class FakeAudioContext{
 sampleRate=48000;state='running';destination={};
 async resume(){this.state='running';}
 async close(){this.state='closed';closed++;}
 createMediaStreamSource(){return {connect:()=>{},disconnect:()=>{}};}
 createScriptProcessor(){processor={onaudioprocess:null,connect:()=>{},disconnect:()=>{}};return processor;}
 async decodeAudioData(){return {};}
 createBufferSource(){return {buffer:null,onended:null as (()=>void)|null,connect(){},disconnect(){},start(){played++;queueMicrotask(()=>this.onended?.());},stop(){this.onended?.();}};}
}
Object.defineProperty(globalThis,'window',{configurable:true,value:{setTimeout,clearTimeout}});
Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:async()=>{if(permissionDenied)throw Error('Microphone permission denied');return {getTracks:()=>[track()]};}}}});
Object.defineProperty(globalThis,'AudioContext',{configurable:true,value:FakeAudioContext});
const vite=await createServer({server:{middlewareMode:true},appType:'custom'});
try{

 globalThis.fetch=async(input,init)=>{
  assert.equal(new Headers(init?.headers).get('X-Lulu-Voice-Account'),'fixture-owner');
  const route=String(input);
  if(route==='/api/speech/whisper/fixture-llama'){
   const {audioWav}=JSON.parse(String(init?.body));const bytes=validateWhisperWav(audioWav);assert.equal(bytes.readUInt32LE(24),16000);assert.equal(bytes.readUInt16LE(22),1);transcriptions++;
   return Response.json({text:empty?'':'Synthetic voice turn '+transcriptions});
  }
  if(route==='/api/speech/edge/fixture-llama'){
   const {text}=JSON.parse(String(init?.body));assert.equal(text,'Synthetic reply '+(ttsCalls+1));ttsCalls++;
   return new Response(new Uint8Array([255,243,100,196]),{headers:{'Content-Type':'audio/mpeg'}});
  }
  throw Error('Unexpected fixture route '+route);
 };
 const {LocalVoiceSession,pcmWav}=await vite.ssrLoadModule('/src/lib/localVoice.ts');
 const phases:string[]=[],errors:string[]=[],submitted:string[]=[];let current=true;
 const session=new LocalVoiceSession('fixture-llama','fixture-owner',{isCurrent:()=>current,onPhase:(p:string)=>phases.push(p),onError:(e:string)=>errors.push(e),onTranscript:async(text:string,source:any)=>{assert.equal(source,session);submitted.push(text);return true;}});
 function signal(){
  const samples=new Float32Array(24000);for(let i=0;i<samples.length;i++)samples[i]=.08*Math.sin(i*.1);
  processor.onaudioprocess({inputBuffer:{getChannelData:()=>samples}});
 }
 assert.throws(()=>pcmWav(new Float32Array(16000),16000),/No audible/);
 for(let i=1;i<=2;i++){
  await session.startTurn();assert.equal(session.phase,'recording');signal();
  await Promise.all([session.finishTurn(),session.finishTurn()]);assert.equal(session.phase,'responding');assert.equal(submitted.length,i);
  await session.speakReply('Synthetic reply '+i);assert.equal(session.phase,'ready');
 }
 assert.equal(transcriptions,2);assert.equal(ttsCalls,2);assert.equal(stopped,2);assert.equal(played,2);
 empty=true;await session.startTurn();signal();await session.finishTurn();assert.equal(session.phase,'ready');assert.equal(submitted.length,2);assert.match(errors.at(-1)!,/did not detect speech/);
 permissionDenied=true;await session.startTurn();assert.equal(session.phase,'ready');assert.match(errors.at(-1)!,/permission denied/);
 permissionDenied=false;await session.startTurn();assert.equal(session.phase,'recording');signal();current=false;await session.finishTurn();assert.equal(transcriptions,3);assert.equal(submitted.length,2);assert.match(errors.at(-1)!,/profile or conversation/);
 current=true;await session.startTurn();assert.equal(session.phase,'recording');signal();current=false;await session.finishTurn();assert.equal(transcriptions,3);assert.equal(submitted.length,2);assert.match(errors.at(-1)!,/changed account/);
 current=true;await session.startTurn();assert.equal(session.phase,'recording');session.close();assert.equal(session.phase,'idle');assert.equal(stopped,6);assert.equal(closed,1);
 await session.finishTurn();assert.equal(transcriptions,3);assert.equal(submitted.length,2);
 assert.ok(phases.includes('transcribing')&&phases.includes('responding')&&phases.includes('speaking'));
 console.log('PASS actual local voice client lifecycle on synthetic WebAudio API fixture: PCM resampling, two successive turns, no duplicate finish, same profile route, release mic per turn/end, empty speech and permission denial, playback done, no production audio.');
}finally{
 await vite.close();globalThis.fetch=originalFetch;for(const [k,d] of [['navigator',nav],['window',win],['AudioContext',audioCtx]] as const){if(d)Object.defineProperty(globalThis,k,d);else delete (globalThis as any)[k];}
}
